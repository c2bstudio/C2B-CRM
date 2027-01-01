// Asks for who is signed in and for the first data of this screen while the app's own scripts still load.
// What to ask for comes from lib/early.ts, which also takes the answers.
(function () {
  try {
    var given = JSON.parse(document.currentScript.dataset.ask);
    if (!new RegExp('(?:^|; )' + given.signedIn + '=1').test(document.cookie)) return;
    // The workspace and the person this browser showed last; the API refuses them when that has changed.
    var last = localStorage.getItem(given.lastShown);
    var ids = (last || '').split(' ');
    if (!ids[1]) return;
    var base = given.own && location.origin !== given.own ? '/api' : given.api;
    var got = {};
    window.c2bEarly = { at: Date.now(), last: last, got: got };
    // Another tab signed in or out: also when the same person is back by now, nothing asked before counts.
    addEventListener('storage', function (e) { if (e.key === given.lastShown || e.key === null) delete window.c2bEarly; });
    var ask = function (path, ws, person) {
      var res = fetch(base + path, { credentials: 'include', headers: ws ? { 'x-workspace-id': ws, 'x-user-id': person } : {} })
        .then(function (r) { return r.ok ? r : null; }, function () { return null; });
      got[path] = { ws: ws, person: person, res: res };
    };
    ask('/v1/auth/me', null, null);
    var at = location.pathname;
    var one = /^\/([a-z]+)\/([0-9a-fA-F-]{36})$/.exec(at);
    if (one && Object.hasOwn(given.records, one[1])) ask('/v1/' + given.records[one[1]] + '/' + one[2], ids[0], ids[1]);
    else if (!location.search && Object.hasOwn(given.lists, at)) given.lists[at].forEach(function (p) { ask('/v1/' + p, ids[0], ids[1]); });
  } catch (e) { /* the app asks for everything itself */ }
})();
