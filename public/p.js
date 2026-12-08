(function () {
  try {
    var d = document,
      n = navigator,
      h = history,
      w = window;
    var off =
      n.doNotTrack == "1" ||
      w.doNotTrack == "1" ||
      n.globalPrivacyControl ||
      n.webdriver;
    var s = d.currentScript || d.querySelector("script[data-site]");
    var sid = s && s.getAttribute("data-site");
    var url = s && new URL("/api/collect", s.src).href;
    function beacon(b) {
      if (off || !sid || !url || d.prerendering) return;
      try {
        if (n.sendBeacon) n.sendBeacon(url, b);
        else
          fetch(url, {
            method: "POST",
            body: b,
            keepalive: true,
            mode: "no-cors",
          });
      } catch (e) {}
    }
    var last;
    function send() {
      var p = location.pathname;
      if (d.prerendering || p === last) return;
      var r = !last && d.referrer;
      last = p;
      beacon(JSON.stringify({ sid: sid, p: p, r: r || undefined }));
    }
    w.pulse = function (t, e) {
      if (t === "event" && e) beacon(JSON.stringify({ sid: sid, n: "" + e }));
    };
    if (off || !sid) return;
    function wrap(k) {
      var o = h[k];
      if (!o) return;
      h[k] = function () {
        var r = o.apply(this, arguments);
        send();
        return r;
      };
    }
    wrap("pushState");
    wrap("replaceState");
    w.addEventListener("popstate", send);
    // Prerendered pages count only once actually shown.
    d.addEventListener("prerenderingchange", send);
    send();
  } catch (e) {}
})();
