/* Puts a form (data-form) or a booking page (data-booking) on any page: <script src=".../embed.js" data-form="<id>" async></script> */
(function () {
  var script = document.currentScript;
  var booking = script && script.getAttribute('data-booking');
  var id = booking || (script && script.getAttribute('data-form'));
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
  var origin = new URL(script.src).origin;

  // Which campaign brought the visitor. Addresses go without their query, which may hold personal details.
  var query = new URLSearchParams();
  new URLSearchParams(location.search).forEach(function (value, key) {
    if (/^utm_(source|medium|campaign|term)$/.test(key)) query.set(key, value.slice(0, 60));
  });
  query.set('landing', location.origin + location.pathname);
  if (document.referrer) query.set('referrer', document.referrer.split(/[?#]/)[0]);

  var frame = document.createElement('iframe');
  frame.src = origin + (booking ? '/f/meet/' : '/f/') + id + '?' + query;
  frame.title = script.getAttribute('data-title') || (booking ? 'Book a meeting' : 'Form');
  frame.style.cssText = 'display:block;width:100%;height:480px;border:0';
  window.addEventListener('message', function (event) {
    if (event.origin !== origin || event.source !== frame.contentWindow || !event.data) return;
    var height = Number(event.data.c2bFormHeight);
    if (height > 0 && height < 10000) frame.style.height = Math.ceil(height) + 'px';
  });
  script.parentNode.insertBefore(frame, script.nextSibling);
})();
