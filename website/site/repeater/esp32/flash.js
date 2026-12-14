// The ESP32 flasher page: a tab per board, each offering ESP Web Tools' install button only where it
// can work (a browser with Web Serial) and only once that board's release has been fetched into
// firmware/<board>/ (release-website.yml). With the script blocked every board's panel shows, and
// none offers a button.
(function () {
  'use strict';

  var tabs = Array.prototype.slice.call(document.querySelectorAll('#boards [role="tab"]'));
  var panels = Array.prototype.slice.call(document.querySelectorAll('.board[data-board]'));

  function select(board) {
    tabs.forEach(function (tab) {
      var on = tab.getAttribute('data-board') === board;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
    });
    panels.forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-board') !== board;
    });
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () {
      var board = tab.getAttribute('data-board');
      select(board);
      history.replaceState(null, '', '#' + board);
    });
    tab.addEventListener('keydown', function (event) {
      var step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      var next = tabs[(i + step + tabs.length) % tabs.length];
      next.click();
      next.focus();
    });
  });

  var wanted = location.hash.replace(/^#/, '');
  var known = tabs.some(function (tab) {
    return tab.getAttribute('data-board') === wanted;
  });
  select(known ? wanted : tabs[0].getAttribute('data-board'));

  if (!('serial' in navigator)) {
    document.getElementById('flash-unsupported').hidden = false;
    return;
  }

  var loaded = false;
  function loadInstaller() {
    if (loaded) return;
    loaded = true;
    var module = document.createElement('script');
    module.type = 'module';
    module.src = '/repeater/esp32/vendor/esp-web-tools/install-button.js';
    document.head.appendChild(module);
  }

  panels.forEach(function (panel) {
    var board = panel.getAttribute('data-board');
    fetch('/repeater/esp32/firmware/' + board + '/manifest.json', { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('no release');
        return response.json();
      })
      .then(function (manifest) {
        var version = panel.querySelector('.flash-version');
        version.textContent = 'Firmware ' + manifest.version + ', the newest release.';
        version.hidden = false;
        loadInstaller();
        panel.querySelector('.flash-install').hidden = false;
      })
      .catch(function () {
        panel.querySelector('.flash-none').hidden = false;
      });
  });
})();
