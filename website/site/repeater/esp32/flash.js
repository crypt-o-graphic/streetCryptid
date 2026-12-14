// The ESP32 flasher page: offer ESP Web Tools' install button only where it can work (a browser
// with Web Serial) and only once a release has been fetched into firmware/ (release-website.yml).
(function () {
  'use strict';

  var $ = function (id) {
    return document.getElementById(id);
  };

  if (!('serial' in navigator)) {
    $('flash-unsupported').hidden = false;
    return;
  }

  fetch('/repeater/esp32/firmware/manifest.json', { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) throw new Error('no release');
      return response.json();
    })
    .then(function (manifest) {
      var version = $('flash-version');
      version.textContent = 'Firmware ' + manifest.version + ', the newest release.';
      version.hidden = false;
      var module = document.createElement('script');
      module.type = 'module';
      module.src = '/repeater/esp32/vendor/esp-web-tools/install-button.js';
      document.head.appendChild(module);
      $('flash-install').hidden = false;
    })
    .catch(function () {
      $('flash-none').hidden = false;
    });
})();
