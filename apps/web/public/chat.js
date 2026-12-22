/* A chat bubble on any page: <script src=".../chat.js" data-chat="<id>" async></script> */
(function () {
  var script = document.currentScript;
  var id = script && script.getAttribute('data-chat');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id) || window.__c2bChat) return;
  window.__c2bChat = true;
  var origin = new URL(script.src).origin;
  var frame = null;
  var open = false;

  var button = document.createElement('button');
  button.type = 'button';
  button.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;width:52px;height:52px;padding:0;border:0;border-radius:10px;background:#1a1a1a;color:#fff;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.25);display:grid;place-items:center';
  button.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

  function show(on) {
    open = on;
    // The page loads only once someone wants to chat, so the bubble costs a visitor nothing.
    if (on && !frame) {
      frame = document.createElement('iframe');
      frame.src = origin + '/f/chat/' + id;
      frame.title = 'Chat';
      frame.style.cssText = 'position:fixed;right:16px;bottom:80px;z-index:2147483000;width:min(380px,calc(100vw - 32px));height:min(560px,calc(100dvh - 96px));border:1px solid rgba(0,0,0,.12);border-radius:10px;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,.2)';
      document.body.appendChild(frame);
    }
    if (frame) frame.style.display = on ? 'block' : 'none';
    button.setAttribute('aria-label', on ? 'Close the chat' : 'Open the chat');
    button.setAttribute('aria-expanded', String(on));
  }
  button.addEventListener('click', function () { show(!open); });
  window.addEventListener('message', function (event) {
    if (!frame || event.origin !== origin || event.source !== frame.contentWindow || !event.data || event.data.c2bChat !== 'close') return;
    show(false);
    button.focus();
  });
  show(false);
  if (document.body) document.body.appendChild(button);
  else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(button); });
})();
