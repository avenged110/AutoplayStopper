// xo-common.js
// Copyright © 2026 avenged110.
// SPDX-License-Identifier: GPL-3.0-only
window.childState = null;
window.addEventListener('message', e => { if (e.data && e.data.childState) window.childState = e.data.childState; });
function askChild(f){ window.childState=null; f.contentWindow.postMessage('state','*'); }
