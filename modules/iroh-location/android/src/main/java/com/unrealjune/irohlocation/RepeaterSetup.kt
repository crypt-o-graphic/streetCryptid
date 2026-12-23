package com.unrealjune.irohlocation

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.companion.AssociationInfo
import android.companion.AssociationRequest
import android.companion.BluetoothLeDeviceFilter
import android.companion.CompanionDeviceManager
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import android.os.Parcelable
import android.util.Log
import expo.modules.kotlin.exception.CodedException
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import uniffi.iroh_location.LocationException
import uniffi.iroh_location.RepeaterSetupReply
import uniffi.iroh_location.RepeaterSetupRequest
import uniffi.iroh_location.RepeaterSetupSession
import uniffi.iroh_location.repeaterSetupGatt

/** A rejection JS can tell apart by `.code` (see `IrohLocation.types.ts`). */
internal class RepeaterSetupException(code: String, message: String) :
  CodedException(code, message, null)

private fun unsupported(message: String) = RepeaterSetupException("RepeaterSetupUnsupported", message)

private fun notConnected() =
  RepeaterSetupException("RepeaterSetupNotConnected", "No repeater board is connected.")

private fun timedOut(what: String) =
  RepeaterSetupException("RepeaterSetupTimeout", "The board did not answer in time ($what).")

private fun disconnected() =
  RepeaterSetupException("RepeaterSetupDisconnected", "The Bluetooth link to the board dropped.")

private fun failed(message: String) = RepeaterSetupException("RepeaterSetupFailed", message)

private const val TAG = "RepeaterSetup"
private const val REQUEST_PICK = 0x5C01
private const val WANTED_MTU = 247
private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

private const val CONNECT_TIMEOUT_MS = 20_000L
private const val SCAN_TIMEOUT_MS = 20_000L
private const val JOIN_TIMEOUT_MS = 60_000L
private const val CLAIM_TIMEOUT_MS = 15_000L
private const val DONE_TIMEOUT_MS = 3_000L

/** What the GATT callback reports, other than notifications (which have their own channel). */
private sealed class GattEvent {
  data class Connected(val status: Int) : GattEvent()
  data class Mtu(val mtu: Int, val status: Int) : GattEvent()
  data class Discovered(val status: Int) : GattEvent()
  data class DescriptorWritten(val status: Int) : GattEvent()
  data class Written(val status: Int) : GattEvent()
}

/**
 * One GATT link to one board, and the Rust session that decides what goes over it.
 *
 * Kotlin only moves bytes: `RepeaterSetupSession` (repeater_setup.rs) chunks, seals and opens.
 * The callback runs on a binder thread and only ever `trySend`s into unlimited channels, so it
 * never blocks; everything that waits does so in a coroutine.
 */
@SuppressLint("MissingPermission") // BLUETOOTH_CONNECT is checked before a link is built.
@Suppress("DEPRECATION") // The pre-33 GATT write calls, guarded by SDK_INT.
private class Link(private val gattUuids: Triple<UUID, UUID, UUID>) {
  val events = Channel<GattEvent>(Channel.UNLIMITED)
  val notes = Channel<ByteArray>(Channel.UNLIMITED)
  @Volatile var alive = true
  lateinit var gatt: BluetoothGatt
  var rx: BluetoothGattCharacteristic? = null
  var session: RepeaterSetupSession? = null

  val callback =
    object : BluetoothGattCallback() {
      override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
        if (newState == BluetoothProfile.STATE_CONNECTED) {
          events.trySend(GattEvent.Connected(status))
        } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
          // Closing with a cause makes whatever is waiting throw it, which is what turns a dropped
          // link into `RepeaterSetupDisconnected` rather than a timeout 60 s later.
          drop()
        }
      }

      override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
        events.trySend(GattEvent.Mtu(mtu, status))
      }

      override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
        events.trySend(GattEvent.Discovered(status))
      }

      override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
        events.trySend(GattEvent.DescriptorWritten(status))
      }

      override fun onCharacteristicWrite(
        g: BluetoothGatt,
        c: BluetoothGattCharacteristic,
        status: Int,
      ) {
        events.trySend(GattEvent.Written(status))
      }

      // API 33+ hands the value over; the default of this overload calls the legacy one, so
      // overriding both and ignoring the legacy one there delivers each notification once.
      override fun onCharacteristicChanged(
        g: BluetoothGatt,
        c: BluetoothGattCharacteristic,
        value: ByteArray,
      ) {
        if (c.uuid == gattUuids.third) notes.trySend(value.copyOf())
      }

      @Deprecated("Below API 33")
      override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
        // The characteristic's value is overwritten by the next notification: copy it now.
        if (c.uuid == gattUuids.third) c.value?.let { notes.trySend(it.copyOf()) }
      }
    }

  fun drop() {
    alive = false
    events.close(disconnected())
    notes.close(disconnected())
  }

  /** Disconnect and release everything. Idempotent, never throws. */
  fun close() {
    drop()
    runCatching { gatt.disconnect() }
    runCatching { gatt.close() }
    runCatching { session?.close() }
    session = null
  }

  /** The next event of type [T], skipping any other (operations are serialized, so none is lost). */
  suspend inline fun <reified T : GattEvent> await(): T {
    while (true) {
      val event = events.receive()
      if (event is T) return event
    }
  }

  /** Retry a GATT operation the stack refused as busy; it frees up within a few milliseconds. */
  private suspend fun start(what: String, op: () -> Boolean) {
    repeat(10) {
      if (!alive) throw disconnected()
      if (op()) return
      delay(30)
    }
    throw failed("Bluetooth refused to $what.")
  }

  suspend fun enableNotifications(tx: BluetoothGattCharacteristic) {
    if (!gatt.setCharacteristicNotification(tx, true)) throw failed("Could not subscribe to the board.")
    val cccd = tx.getDescriptor(CCCD) ?: throw failed("The board's setup service is incomplete.")
    val enable = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
    start("subscribe to the board") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        gatt.writeDescriptor(cccd, enable) == BluetoothStatusCodes.SUCCESS
      } else {
        cccd.value = enable
        gatt.writeDescriptor(cccd)
      }
    }
    val written = await<GattEvent.DescriptorWritten>()
    if (written.status != BluetoothGatt.GATT_SUCCESS) {
      throw failed("Could not subscribe to the board (status ${written.status}).")
    }
  }

  /** One chunk to `rx`, with response; returns once the board has acknowledged it. */
  suspend fun write(chunk: ByteArray) {
    val rx = rx ?: throw notConnected()
    start("write to the board") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        gatt.writeCharacteristic(rx, chunk, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
          BluetoothStatusCodes.SUCCESS
      } else {
        rx.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        rx.value = chunk
        gatt.writeCharacteristic(rx)
      }
    }
    val written = await<GattEvent.Written>()
    if (written.status != BluetoothGatt.GATT_SUCCESS) {
      throw failed("The board refused a write (status ${written.status}).")
    }
  }

  /** Write every chunk in order, then feed notifications until a whole reply has arrived. */
  suspend fun exchange(chunks: List<ByteArray>): RepeaterSetupReply {
    val session = session ?: throw notConnected()
    for (chunk in chunks) write(chunk)
    while (true) {
      val note = notes.receive()
      val reply =
        try {
          session.feed(note)
        } catch (e: LocationException) {
          throw failed("The board's answer did not make sense: ${e.message}")
        }
      if (reply != null) return reply
    }
  }
}

/**
 * Setting a repeater board up over Bluetooth: the CompanionDeviceManager picker, one GATT
 * conversation at a time, and the requests `IrohLocation.types.ts` declares.
 *
 * Owned by `IrohLocationModule`, which forwards its activity results here.
 */
@SuppressLint("MissingPermission") // BLUETOOTH_CONNECT is checked in `connect`.
internal class RepeaterSetup(
  private val context: () -> Context?,
  private val activity: () -> Activity?,
) {
  private val gattUuids: Triple<UUID, UUID, UUID> by lazy {
    val g = repeaterSetupGatt()
    Triple(UUID.fromString(g.service), UUID.fromString(g.rx), UUID.fromString(g.tx))
  }

  /** Serializes conversations: one request in flight, one link at a time. */
  private val talk = Mutex()
  @Volatile private var link: Link? = null
  @Volatile private var address: String? = null

  /** The association made by the last pick, for `end(forget = true)`; API 33+ ids only. */
  @Volatile private var associationId: Int? = null
  @Volatile private var pending: CompletableDeferred<Map<String, Any?>?>? = null
  @Volatile private var pickerShown = false

  private fun contextOrThrow(): Context =
    context() ?: throw failed("No application context.")

  private fun bluetooth(ctx: Context) =
    (ctx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

  fun supported(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    val ctx = context() ?: return false
    val pm = ctx.packageManager
    if (!pm.hasSystemFeature(PackageManager.FEATURE_COMPANION_DEVICE_SETUP)) return false
    if (!pm.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)) return false
    return runCatching { bluetooth(ctx)?.isEnabled == true }.getOrDefault(false)
  }

  // ── Picking ──────────────────────────────────────────────────────────────────────────────────

  /** The system's companion-device picker, filtered to boards in setup; null when dismissed. */
  @Suppress("DEPRECATION")
  suspend fun pick(): Map<String, Any?>? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) throw unsupported("Needs Android 8.")
    val ctx = contextOrThrow()
    val cdm =
      ctx.getSystemService(CompanionDeviceManager::class.java)
        ?: throw unsupported("This phone has no companion device picker.")
    val filter =
      BluetoothLeDeviceFilter.Builder()
        .setScanFilter(ScanFilter.Builder().setServiceUuid(ParcelUuid(gattUuids.first)).build())
        .build()
    val request = AssociationRequest.Builder().addDeviceFilter(filter).setSingleDevice(false).build()

    // A second pick replaces the first; the first resolves as dismissed.
    pending?.complete(null)
    val result = CompletableDeferred<Map<String, Any?>?>()
    pending = result
    pickerShown = false

    val callback =
      object : CompanionDeviceManager.Callback() {
        // Below API 33.
        override fun onDeviceFound(sender: IntentSender) = launchPicker(sender, result)

        // API 33+; overriding it means the legacy `onDeviceFound` is not also called.
        override fun onAssociationPending(sender: IntentSender) = launchPicker(sender, result)

        override fun onAssociationCreated(info: AssociationInfo) {
          associationOf(info)?.let { result.complete(it) }
        }

        override fun onFailure(error: CharSequence?) {
          // Once the picker is up, a failure is the person backing out of it (API 33+ reports a
          // cancel here as well as in the activity result). Before that, nothing was found.
          if (pickerShown) {
            result.complete(null)
          } else {
            result.completeExceptionally(failed("No repeater board was found${error?.let { ": $it" } ?: "."}"))
          }
        }
      }

    withContext(Dispatchers.Main) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        cdm.associate(request, ctx.mainExecutor, callback)
      } else {
        cdm.associate(request, callback, null)
      }
    }
    return try {
      result.await()
    } finally {
      if (pending === result) pending = null
    }
  }

  private fun launchPicker(sender: IntentSender, result: CompletableDeferred<Map<String, Any?>?>) {
    if (pickerShown) return
    val act = activity()
    if (act == null) {
      result.completeExceptionally(failed("The app is not in the foreground."))
      return
    }
    try {
      // CDM calls back on the main thread (main executor / null handler), as an activity needs.
      act.startIntentSenderForResult(sender, REQUEST_PICK, null, 0, 0, 0)
      pickerShown = true
    } catch (e: IntentSender.SendIntentException) {
      result.completeExceptionally(failed("Could not show the device picker: ${e.message}"))
    }
  }

  /** From the module's `OnActivityResult`. */
  fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    if (requestCode != REQUEST_PICK) return
    val result = pending ?: return
    if (resultCode != Activity.RESULT_OK) {
      result.complete(null)
      return
    }
    // API 33+ may also answer through `onAssociationCreated`; whichever lands first wins.
    accessoryFrom(data)?.let { result.complete(it) }
  }

  @Suppress("DEPRECATION")
  private fun accessoryFrom(data: Intent?): Map<String, Any?>? {
    data ?: return null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      data
        .getParcelableExtra(CompanionDeviceManager.EXTRA_ASSOCIATION, AssociationInfo::class.java)
        ?.let { info -> associationOf(info)?.let { return it } }
    }
    return when (val found = data.getParcelableExtra<Parcelable>(CompanionDeviceManager.EXTRA_DEVICE)) {
      is ScanResult -> accessory(found.device, found.scanRecord?.deviceName)
      is BluetoothDevice -> accessory(found, null)
      else -> null
    }
  }

  private fun associationOf(info: AssociationInfo): Map<String, Any?>? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return null
    associationId = info.id
    var mac = info.deviceMacAddress?.toString()
    var name = info.displayName?.toString()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val associated = info.associatedDevice
      val ble = associated?.bleDevice
      val device = ble?.device ?: associated?.bluetoothDevice
      if (mac == null) mac = device?.address
      if (name == null) name = ble?.scanRecord?.deviceName
    }
    mac ?: return null
    // getRemoteDevice wants upper case; MacAddress prints lower.
    return mapOf("accessoryId" to mac.uppercase(Locale.ROOT), "name" to name)
  }

  private fun accessory(device: BluetoothDevice, advertised: String?): Map<String, Any?> {
    // `name` needs BLUETOOTH_CONNECT on 31+; the advert's own name does not.
    val name = advertised ?: runCatching { device.name }.getOrNull()
    return mapOf("accessoryId" to device.address, "name" to name)
  }

  // ── The conversation ─────────────────────────────────────────────────────────────────────────

  /** Connect, agree keys and ask what the board is. Ends any earlier conversation first. */
  suspend fun connect(accessoryId: String): Map<String, Any?> {
    val ctx = contextOrThrow()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
    ) {
      throw failed("Nearby devices permission is off, so the app cannot talk to the board.")
    }
    val adapter = bluetooth(ctx) ?: throw unsupported("This phone has no Bluetooth.")
    if (!runCatching { adapter.isEnabled }.getOrDefault(false)) throw unsupported("Bluetooth is off.")
    val device =
      try {
        adapter.getRemoteDevice(accessoryId)
      } catch (e: IllegalArgumentException) {
        throw failed("Not a Bluetooth address: $accessoryId")
      }

    // Closing the old link first makes a request still in flight on it give up the lock at once.
    link?.close()
    link = null
    return talk.withLock {
      val l = Link(gattUuids)
      try {
        val info = bounded("connect", CONNECT_TIMEOUT_MS) { open(l, ctx, device) }
        link = l
        address = accessoryId
        info
      } catch (e: Throwable) {
        l.close()
        // A link that drops before the board is ready is a failed connect, not a dropped call.
        if (e is RepeaterSetupException && e.code == "RepeaterSetupDisconnected") {
          throw failed("Could not connect to the board.")
        }
        throw e
      }
    }
  }

  private suspend fun open(l: Link, ctx: Context, device: BluetoothDevice): Map<String, Any?> {
    l.gatt =
      device.connectGatt(ctx, false, l.callback, BluetoothDevice.TRANSPORT_LE)
        ?: throw failed("Could not connect to the board.")
    val connected = l.await<GattEvent.Connected>()
    if (connected.status != BluetoothGatt.GATT_SUCCESS) {
      throw failed("Could not connect to the board (status ${connected.status}).")
    }
    // A refused MTU request leaves the default 23.
    val mtu =
      if (l.gatt.requestMtu(WANTED_MTU)) {
        l.await<GattEvent.Mtu>().let { if (it.status == BluetoothGatt.GATT_SUCCESS) it.mtu else 23 }
      } else {
        23
      }
    if (!l.gatt.discoverServices()) throw failed("Could not read the board's services.")
    val discovered = l.await<GattEvent.Discovered>()
    if (discovered.status != BluetoothGatt.GATT_SUCCESS) {
      throw failed("Could not read the board's services (status ${discovered.status}).")
    }
    val (serviceUuid, rxUuid, txUuid) = gattUuids
    val service =
      l.gatt.getService(serviceUuid) ?: throw failed("That device is not a board in setup.")
    l.rx = service.getCharacteristic(rxUuid) ?: throw failed("The board's setup service is incomplete.")
    val tx = service.getCharacteristic(txUuid) ?: throw failed("The board's setup service is incomplete.")
    l.enableNotifications(tx)

    val session = RepeaterSetupSession((mtu - 3).coerceAtLeast(20).toUInt())
    l.session = session
    val hello = rust { session.hello() }
    if (l.exchange(hello) !is RepeaterSetupReply.Ready) throw failed("The board did not agree keys.")
    return infoOf(answer(l, RepeaterSetupRequest.Info))
  }

  suspend fun scan(): List<Map<String, Any?>> {
    val reply = request("scan", RepeaterSetupRequest.Scan, SCAN_TIMEOUT_MS)
    val networks = (reply as? RepeaterSetupReply.Networks) ?: throw unexpected(reply)
    return networks.networks.map {
      mapOf("ssid" to it.ssid, "rssi" to it.rssi.toLong(), "open" to it.open)
    }
  }

  suspend fun join(ssid: String, password: String): Map<String, Any?> {
    val reply = request("join", RepeaterSetupRequest.Join(ssid, password), JOIN_TIMEOUT_MS)
    val joined = (reply as? RepeaterSetupReply.Joined) ?: throw unexpected(reply)
    return mapOf("address" to joined.address, "error" to joined.error)
  }

  /** Name the board (`null` clears it); resolves with the name as the board kept it. */
  suspend fun name(name: String?): Map<String, Any?> {
    val reply = request("name", RepeaterSetupRequest.Name(name), CLAIM_TIMEOUT_MS)
    val named = (reply as? RepeaterSetupReply.Named) ?: throw unexpected(reply)
    named.error?.let { throw RepeaterSetupException("RepeaterSetupBoard", it) }
    return mapOf("name" to named.name)
  }

  suspend fun claim(): Map<String, Any?> {
    val reply = request("claim", RepeaterSetupRequest.Claim, CLAIM_TIMEOUT_MS)
    val claim = (reply as? RepeaterSetupReply.Claim) ?: throw unexpected(reply)
    return mapOf("url" to claim.url, "claimed" to claim.claimed)
  }

  /** Goodbye, disconnect, and optionally forget the pairing. Never throws. */
  suspend fun end(forget: Boolean) {
    val l = link
    if (l != null && l.alive) {
      // Best effort: a request still in flight (a join) holds the lock past this, and then the
      // close below is what ends it.
      runCatching {
        withTimeoutOrNull(DONE_TIMEOUT_MS) { talk.withLock { answer(l, RepeaterSetupRequest.Done) } }
      }
    }
    l?.close()
    if (link === l) link = null
    if (forget) {
      runCatching { forget() }.onFailure { Log.w(TAG, "disassociate failed", it) }
      associationId = null
    }
  }

  /** Close the link without a goodbye (the module is going away). */
  fun close() {
    link?.close()
    link = null
    pending?.complete(null)
  }

  @Suppress("DEPRECATION")
  private fun forget() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val ctx = context() ?: return
    val cdm = ctx.getSystemService(CompanionDeviceManager::class.java) ?: return
    val mac = address
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      // The id from this run's pick, else every association with this board's address (a pick
      // from an earlier run of the process).
      val ids =
        associationId?.let { listOf(it) }
          ?: cdm.myAssociations
            .filter { mac != null && it.deviceMacAddress?.toString().equals(mac, ignoreCase = true) }
            .map { it.id }
      ids.forEach { cdm.disassociate(it) }
    } else if (mac != null) {
      cdm.associations.filter { it.equals(mac, ignoreCase = true) }.forEach { cdm.disassociate(it) }
    }
  }

  /** One request on the current link, serialized and bounded. */
  private suspend fun request(
    what: String,
    request: RepeaterSetupRequest,
    timeoutMs: Long,
  ): RepeaterSetupReply =
    talk.withLock {
      val l = link?.takeIf { it.alive } ?: throw notConnected()
      try {
        bounded(what, timeoutMs) { answer(l, request) }
      } catch (e: RepeaterSetupException) {
        // A reply that lands after a timeout would be read as the answer to the next request,
        // and a dropped link cannot be used again: either way this conversation is over.
        if (e.code == "RepeaterSetupTimeout" || e.code == "RepeaterSetupDisconnected") {
          l.close()
          if (link === l) link = null
        }
        throw e
      }
    }

  /** Seal, exchange, and turn the board's own refusal into `RepeaterSetupBoard`. */
  private suspend fun answer(l: Link, request: RepeaterSetupRequest): RepeaterSetupReply {
    val session = l.session ?: throw notConnected()
    val reply = l.exchange(rust { session.seal(request) })
    if (reply is RepeaterSetupReply.Error) throw RepeaterSetupException("RepeaterSetupBoard", reply.message)
    return reply
  }

  private fun infoOf(reply: RepeaterSetupReply): Map<String, Any?> {
    val info = (reply as? RepeaterSetupReply.Info) ?: throw unexpected(reply)
    return mapOf(
      "endpointId" to info.endpointId,
      "name" to info.name,
      "firmware" to info.firmware,
      "wifi" to info.wifi,
      "claimed" to info.claimed,
    )
  }

  private fun unexpected(reply: RepeaterSetupReply) =
    failed("The board answered with something else (${reply::class.simpleName}).")

  private inline fun <T> rust(block: () -> T): T =
    try {
      block()
    } catch (e: LocationException) {
      throw failed("Repeater setup: ${e.message}")
    }

  private suspend fun <T> bounded(what: String, timeoutMs: Long, block: suspend () -> T): T =
    try {
      withTimeout(timeoutMs) { block() }
    } catch (e: TimeoutCancellationException) {
      throw timedOut(what)
    } catch (e: SecurityException) {
      throw failed("Nearby devices permission is off, so the app cannot talk to the board.")
    }
}
