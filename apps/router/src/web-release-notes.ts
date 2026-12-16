import { T3_RELEASE } from "@turbostart/core";

// A browser has no desktop release feed. Keep this outside T3's app root,
// with no script access to the page, pairing URL, credentials or update action.
export const webReleaseNotes = `<style>
#ts-news, #ts-notes {border:0; color:#292435; background:#f2effb; font:500 13px/1.45 system-ui,sans-serif}
.dark :is(#ts-news,#ts-notes) {color:#eee9ff; background:#231e31}
#ts-news[open] {position:relative; inset:auto; display:flex; box-sizing:border-box; margin:0; max-width:none; width:100%; height:36px; padding:0 4px 0 12px; align-items:center; justify-content:center; gap:8px}
#ts-news[open] + #root {height:calc(100dvh - 36px)!important; min-height:0!important; contain:layout paint}
#ts-news[open] + #root :is([class~="h-dvh!"],[class~="h-svh"],[class~="h-dvh"]) {max-height:calc(100dvh - 36px)!important; min-height:0!important}
#ts-news form {position:absolute;right:2px}
#ts-news button, #ts-notes a {background:none; border:0; cursor:pointer; color:#6040a6; text-decoration:underline; text-underline-offset:3px; padding:6px 2px}
.dark #ts-news button,.dark #ts-notes a {color:#cbb7ff}
#ts-news form button {width:34px; font-size:20px; line-height:1; text-decoration:none; color:inherit}
#ts-notes {position:fixed; inset:44px 0 auto; width:min(360px,92vw); box-sizing:border-box; padding:16px; border-radius:12px; margin:0 auto; box-shadow:0 8px 34px #0003; max-height:80dvh; overflow:auto}
#ts-notes p {margin:8px 0}
</style>
<div id="ts-notes" popover aria-label="T3 Code release notes">
<strong>What’s new in T3 Code ${T3_RELEASE}</strong>
<p>Group related threads, search the terminal, and quote selected lines from a file in chat.</p>
<p>If you have permission to update this server, use the arrow in the sidebar. Finish active work first. The server will briefly restart.</p>
<a href="https://github.com/pingdotgg/t3code/releases/tag/v${T3_RELEASE}" target="_blank" rel="noopener noreferrer">Full changelog ↗</a>
</div>
<dialog open id="ts-news" aria-label="T3 Code release">
<strong>T3 Code ${T3_RELEASE}</strong>
<button type="button" popovertarget="ts-notes">What’s new</button>
<form method="dialog"><button aria-label="Dismiss release notes">×</button></form>
</dialog>`;
