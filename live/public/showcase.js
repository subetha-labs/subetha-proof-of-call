// The showcase page: recorded runs only. No request is made from here; everything shown comes from
// showcase-data.js (generated from showcase/*/record.json). Every value is written with textContent.
(function () {
  "use strict";
  var data = window.PROOF_OF_CALL_SHOWCASE;
  if (!data || !data.records) return;
  var body = document.body;
  var reportBase = body.getAttribute("data-report-base") || "";
  var EXPLORER_TX = "https://sepolia.basescan.org/tx/";

  function byId(id) { return document.getElementById(id); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function add(parent) {
    for (var i = 1; i < arguments.length; i += 1) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }
  function record(role) { return data.records[data.roles[role]]; }
  // Opened from disk the record pages are files (…/report.html); served by the live service they are /showcase/<slug>/report.
  var reportSuffix = body.getAttribute("data-report-suffix") || "/report.html";
  function reportHref(rec) { return reportBase + rec.slug + reportSuffix; }

  // 6-decimal test USDC, from the smallest unit, without rounding.
  function money(atomic) {
    var digits = String(atomic).replace(/[^0-9]/g, "") || "0";
    while (digits.length < 7) digits = "0" + digits;
    var whole = digits.slice(0, -6);
    var frac = digits.slice(-6).replace(/0+$/, "");
    return whole + (frac ? "." + frac : "") + " test USDC";
  }
  function when(iso) {
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(iso));
    return m ? m[1] + " " + m[2] + " UTC" : "";
  }
  function isTx(ref) { return typeof ref === "string" && /^0x[0-9a-fA-F]{64}$/.test(ref); }
  function txLink(ref) {
    if (!isTx(ref)) return el("span", "none-recorded", "none recorded");
    var a = el("a", "tx", ref.slice(0, 10) + "…" + ref.slice(-6));
    a.href = EXPLORER_TX + ref;
    a.rel = "noopener";
    a.title = ref;
    return a;
  }
  function mark(kind, text) { return el("span", "mark mark-" + kind, text); }
  function row(label, valueNode) {
    var r = el("div", "row");
    add(r, el("span", "row-label", label));
    var v = el("span", "row-value");
    if (typeof valueNode === "string") v.textContent = valueNode; else add(v, valueNode);
    add(r, v);
    return r;
  }
  function apiText(api) { return api.method + " https://" + api.host + api.path; }
  function matched(rec) { return rec.verdict.claims.filter(function (c) { return c.status === "backed"; }).length; }
  // The headline of a task, word for word as the requester's task report states it (agents/requester/src/task-report.ts).
  function headlineOf(verdict) {
    var s = verdict.summary;
    if (s.quotes === "all_matched") return "All " + s.claims + " submitted " + (s.claims === 1 ? "quote" : "quotes") + " matched proven API responses";
    if (s.quotes === "some_matched") return s.backedClaims + " of " + s.claims + " submitted quotes matched proven API responses";
    return s.claims === 0 ? "The worker submitted no quote: nothing in the answer was compared with a proven API response" : "None of the submitted quotes matched a proven API response";
  }

  // Where `needle` first stands in `haystack` as a whole token at or after `from`, or -1. The same rule as the
  // requester's verdict (agents/requester/src/task-verdict.ts, tokenAt): the character before is not a letter, a
  // digit, a dot or a sign; the character after is not a letter or a digit and does not continue a decimal. So
  // 1550 is not marked in 1550.7, 1.21 not in -1.21, hello not in helloworld. A test compares the two functions.
  /* tokenAt:start */
  function tokenAt(haystack, needle, from) {
    if (needle.length === 0) return -1;
    for (var start = from; ; ) {
      var at = haystack.indexOf(needle, start);
      if (at === -1) return -1;
      var before = at === 0 ? "" : haystack.charAt(at - 1);
      var after = haystack.charAt(at + needle.length);
      var next = haystack.charAt(at + needle.length + 1);
      var startsWithSign = needle.charAt(0) === "-" || needle.charAt(0) === "+";
      var beforeOk = before === "" || !(startsWithSign ? /[A-Za-z0-9.]/ : /[A-Za-z0-9.+-]/).test(before);
      var afterOk = after === "" || (!/[A-Za-z0-9]/.test(after) && !(after === "." && /[0-9]/.test(next)));
      if (beforeOk && afterOk) return at;
      start = at + 1;
    }
  }
  /* tokenAt:end */

  // ---- 1. The pair ---------------------------------------------------------------------------------------------
  var a = record("pairVerified");
  var b = record("pairNoProof");
  byId("pair-a-answer").textContent = a.verdict.answer.text;
  byId("pair-b-answer").textContent = b.verdict.answer.text;
  byId("pair-a-time").textContent = when(a.recordedAt);
  byId("pair-b-time").textContent = when(b.recordedAt);

  function evidence(rec, target) {
    var call = rec.verdict.calls[0];
    var marks = el("div", "marks");
    add(marks, mark("paid", "Payment recorded"), call.verified ? mark("call", "Call verified") : mark("unverified", "Call not verified"));
    add(target, marks);
    var head = el("p", "evidence-head", call.verified
      ? "The worker returned a proof bundle. The Router's Verifier had witnessed the call, and the requester decrypted the response itself."
      : "No proof bundle. The worker returned nothing that shows the API was called, so the call stays unverified.");
    // Focus goes here when the evidence is revealed, so that Tab continues into the links of the two panels.
    head.tabIndex = -1;
    head.id = target.id + "-head";
    add(target, head);
    var rows = el("div", "rows");
    add(rows,
      row("API named in the mandate", el("code", null, apiText(call.api))),
      row("Paid by the requester", money(call.total)),
      row("Requester → Router", txLink(call.inboundTxRef)),
      row("Router's credential → API", txLink(call.outboundTxRef)),
      row("Submitted quotes", headlineOf(rec.verdict)));
    add(target, rows);
    add(target, el("p", "evidence-limit", call.verified
      ? "This says the call happened and the quoted values are in its response. It does not say the answer is right."
      : "This says nothing shows the call happened. It does not say the answer is wrong."));
    var link = el("a", "more", "Open this run's record");
    link.href = reportHref(rec);
    add(target, link);
  }
  evidence(a, byId("pair-a-evidence"));
  evidence(b, byId("pair-b-evidence"));

  var revealButton = byId("reveal");
  revealButton.addEventListener("click", function () {
    var open = byId("pair").getAttribute("data-revealed") !== "true";
    byId("pair").setAttribute("data-revealed", open ? "true" : "false");
    byId("pair-a-evidence").hidden = !open;
    byId("pair-b-evidence").hidden = !open;
    byId("reveal-claim").hidden = !open;
    revealButton.setAttribute("aria-expanded", open ? "true" : "false");
    revealButton.textContent = open ? "Hide the evidence" : "Reveal the evidence";
    // Say what appeared, and put the keyboard where it appeared: the panels stand before this button in the page,
    // so without this a forward Tab would skip their links. Hiding the evidence brings the focus back to the button.
    byId("reveal-status").textContent = open
      ? "Evidence revealed. Worker A: payment recorded, call verified. Worker B: payment recorded, call not verified."
      : "Evidence hidden.";
    if (open) byId("pair-a-evidence-head").focus({ preventScroll: true });
    else revealButton.focus({ preventScroll: true });
  });

  // ---- 2. Inspect a quoted value -------------------------------------------------------------------------------
  var task = record("inspect");
  byId("inspect-task").textContent = task.instruction;
  var annotations = {};
  (task.annotations || []).forEach(function (note) { annotations[note.claimIndex] = note; });
  var callsByNumber = {};
  task.verdict.calls.forEach(function (c) { callsByNumber[c.callNumber] = c; });
  var responsesByNumber = {};
  task.responses.forEach(function (r) { responsesByNumber[r.callNumber] = r; });

  // Sentences of the answer; a full stop inside a number is not followed by a space, so numbers stay whole.
  var sentences = task.verdict.answer.text.split(/(?<=[.!?])\s+/);
  var taken = {};
  var prose = byId("inspect-prose");
  var buttons = [];
  sentences.forEach(function (sentence, sentenceIndex) {
    var ranges = [];
    task.verdict.claims.forEach(function (claim, index) {
      if (taken[index] || claim.status !== "backed") return;
      var from = 0;
      while (true) {
        // A quote is marked only as a whole value, by the verdict's own rule (tokenAt below).
        var at = tokenAt(sentence, claim.quote, from);
        if (at === -1) return;
        var end = at + claim.quote.length;
        var clash = ranges.some(function (r) { return at < r.end && end > r.at; });
        if (!clash) { ranges.push({ at: at, end: end, index: index }); taken[index] = true; return; }
        from = at + 1;
      }
    });
    ranges.sort(function (x, y) { return x.at - y.at; });
    var span = el("span", ranges.length === 0 ? "sentence unquoted" : "sentence");
    var cursor = 0;
    ranges.forEach(function (r) {
      if (r.at > cursor) add(span, document.createTextNode(sentence.slice(cursor, r.at)));
      var button = el("button", "quote" + (annotations[r.index] ? " quote-flagged" : ""), sentence.slice(r.at, r.end));
      button.type = "button";
      button.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-label", "Value " + sentence.slice(r.at, r.end) + ": show the matching response value");
      button.addEventListener("click", function () { select(button, function () { showClaim(r.index); }); });
      buttons.push(button);
      add(span, button);
      cursor = r.end;
    });
    if (cursor < sentence.length) add(span, document.createTextNode(sentence.slice(cursor)));
    if (ranges.length === 0) {
      var plain = el("button", "unquoted-button", null);
      plain.type = "button";
      plain.setAttribute("aria-pressed", "false");
      // Move the sentence text into the button so the whole sentence is the control.
      plain.textContent = span.textContent;
      span.textContent = "";
      plain.addEventListener("click", function () { select(plain, function () { showUnquoted(sentence); }); });
      buttons.push(plain);
      add(span, plain);
    }
    add(prose, span);
    if (sentenceIndex < sentences.length - 1) add(prose, document.createTextNode(" "));
  });

  function select(button, show) {
    buttons.forEach(function (other) { other.setAttribute("aria-pressed", other === button ? "true" : "false"); });
    byId("detail-empty").hidden = true;
    var target = byId("detail-body");
    target.hidden = false;
    target.textContent = "";
    show();
  }

  // The decrypted response as indented JSON, with the values at the matched paths marked.
  function renderJson(value, path, targets, indent, out) {
    var pad = new Array(indent + 1).join("  ");
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      var keys = Object.keys(value);
      add(out, document.createTextNode("{\n"));
      keys.forEach(function (key, i) {
        add(out, document.createTextNode(pad + "  " + JSON.stringify(key) + ": "));
        renderJson(value[key], path ? path + "." + key : key, targets, indent + 1, out);
        add(out, document.createTextNode(i < keys.length - 1 ? ",\n" : "\n"));
      });
      add(out, document.createTextNode(pad + "}"));
      return;
    }
    var text = JSON.stringify(value);
    if (targets.indexOf(path) !== -1) add(out, el("mark", null, text)); else add(out, document.createTextNode(text));
  }

  function showClaim(index) {
    var claim = task.verdict.claims[index];
    var call = callsByNumber[claim.callNumber];
    var response = responsesByNumber[claim.callNumber];
    var target = byId("detail-body");
    add(target, el("p", "label", "Submitted quote"));
    add(target, el("p", "detail-value", claim.quote));
    add(target, el("p", "detail-sentence", "In the worker's sentence: “" + claim.text + "”"));
    var note = annotations[index];
    if (note) {
      var callout = el("div", "callout");
      add(callout, el("p", "callout-title", "Note from the demonstration"), el("p", null, note.text));
      add(target, callout);
    }
    var statuses = el("div", "statuses");
    var s1 = el("div", "status");
    add(s1, mark("quote", "Quote matched"), el("p", null, "Found as a whole value at " + claim.where.join(", ") + " in the response of call " + claim.callNumber + "."));
    var s2 = el("div", "status");
    add(s2, call && call.verified ? mark("call", "Call verified") : mark("unverified", "Call not verified"), el("p", null, call ? apiText(call.api) + ", witnessed by the Router's Verifier; the requester decrypted the response itself." : ""));
    var s3 = el("div", "status");
    add(s3, mark("none", "Not checked"), el("p", null, "What the sentence means, and the worker's reasoning."));
    add(statuses, s1, s2, s3);
    add(target, statuses);
    if (call) {
      var rows = el("div", "rows");
      add(rows,
        row("Recorded cost of call " + call.callNumber, money(call.total) + " (the whole call, not this value)"),
        row("Requester → Router", txLink(call.inboundTxRef)),
        row("Router's credential → API", txLink(call.outboundTxRef)));
      add(target, rows);
    }
    if (response) {
      add(target, el("p", "label", "Response the requester decrypted (" + response.bytes + " bytes)"));
      var pre = el("pre", "json");
      try { renderJson(JSON.parse(response.text), "", claim.where, 0, pre); } catch (error) { pre.textContent = response.text; }
      add(target, pre);
      add(target, el("p", "hash", "sha256 " + response.sha256));
    }
  }

  function showUnquoted(sentence) {
    var target = byId("detail-body");
    add(target, el("p", "label", "A sentence without a submitted quote"));
    add(target, el("p", "detail-sentence strong", "“" + sentence + "”"));
    var statuses = el("div", "statuses");
    var s = el("div", "status");
    add(s, mark("none", "Not checked"), el("p", null, "The worker submitted no quote for this sentence, so nothing about it was compared with a response. It is the worker's own statement."));
    add(statuses, s);
    add(target, statuses);
  }

  // ---- 3. The requester's record -------------------------------------------------------------------------------
  function receipt(rec, target) {
    var v = rec.verdict;
    add(target, el("p", "receipt-title", "Requester's record"));
    add(target, el("p", "receipt-meta", "Task " + v.taskId + " · " + when(rec.recordedAt) + " · Base Sepolia testnet"));
    add(target, el("p", "receipt-section", "Paid API calls · from the requester's ledger"));
    v.calls.forEach(function (call) {
      var line = el("div", "receipt-line");
      var left = el("div", "receipt-left");
      add(left, el("span", "receipt-no", "#" + call.callNumber), el("code", null, call.api.host + call.api.path));
      var right = el("div", "receipt-right");
      add(right, call.verified ? mark("call", "Call verified") : mark("unverified", "Call not verified"), el("span", "receipt-amount", money(call.total)));
      add(line, left, right);
      add(target, line);
      var txs = el("p", "receipt-tx");
      add(txs, document.createTextNode("paid "), txLink(call.inboundTxRef), document.createTextNode(" · to the API "), txLink(call.outboundTxRef));
      add(target, txs);
    });
    var total = el("div", "receipt-line receipt-total");
    add(total, el("span", null, "Spent of the mandate's cap"), el("span", "receipt-amount", money(v.summary.consumed) + " of " + money(v.summary.totalMax)));
    add(target, total);
    add(target, el("p", "receipt-section", "Submitted quotes"));
    var quotes = el("div", "receipt-line");
    add(quotes, el("span", null, "Matched proven API responses"), el("span", "receipt-amount", matched(rec) + " of " + v.claims.length));
    add(target, quotes);
    add(target, el("p", "receipt-note", headlineOf(v) + "."));
    add(target, el("p", "receipt-section", "Not checked"));
    var limits = el("ul", "receipt-limits");
    (v.notChecked || []).forEach(function (line) { add(limits, el("li", null, line)); });
    add(target, limits);
    if (v.uncheckedSentences && v.uncheckedSentences.length > 0) add(target, el("p", "receipt-note", v.uncheckedSentences.length + (v.uncheckedSentences.length === 1 ? " sentence" : " sentences") + " of the answer with no matched quote."));
    add(target, el("p", "receipt-section", "The mandate"));
    var allowed = el("ul", "receipt-apis");
    rec.mandate.allow.forEach(function (api) { add(allowed, el("li", null, api.host + api.path)); });
    add(target, allowed);
    add(target, el("p", "receipt-note", "At most " + money(rec.mandate.perCallMaxTotal) + " per call, " + money(rec.mandate.totalMax) + " in total, " + rec.mandate.maxCalls + " calls."));
    var link = el("a", "more", "Open the full record");
    link.href = reportHref(rec);
    add(target, link);
  }
  receipt(task, byId("receipt"));

  function example(rec, headline, detail) {
    var item = el("li", "example");
    var a2 = el("a", "example-link");
    a2.href = reportHref(rec);
    add(a2, el("span", "example-head", headline), el("span", "example-detail", detail), el("span", "example-time", when(rec.recordedAt) + " · recorded testnet run"));
    add(item, a2);
    return item;
  }
  var ledger = record("ledger");
  var refused = record("refused");
  var refusal = refused.verdict.refusals[0] || {};
  add(byId("examples"),
    example(b, "Payment recorded. Call not verified.", "The requester paid " + money(b.verdict.calls[0].total) + " to the Router. The worker returned no proof bundle. Paying for access is not evidence that the call happened."),
    example(ledger, "The answer mentions one call. The ledger shows " + ledger.verdict.calls.length + ".", "The worker wrote: “" + ledger.verdict.answer.text.split(/(?<=[.!?])\s+/)[0] + "” The requester's record lists every call it paid for."),
    example(refused, "Refused before payment.", "The worker asked to be paid for " + (refusal.host || "an API") + (refusal.path || "") + ", which the mandate does not name. Nothing was signed."));

  // ---- 4. Try it, boundaries -------------------------------------------------------------------------------------
  byId("fresh-link").href = body.getAttribute("data-fresh-run-href") || "./";
  var origin = body.getAttribute("data-mcp-origin") || window.location.origin;
  // The parts about a connected agent are absent when the service runs without agent tasks: each is used only if present.
  if (byId("mcp-command")) byId("mcp-command").textContent = "claude mcp add --transport http proof-of-call " + origin + "/mcp";
  function copier(buttonId, sourceId) {
    var button = byId(buttonId);
    if (!button || !byId(sourceId)) return;
    button.addEventListener("click", function () {
      var text = byId(sourceId).textContent;
      var done = function () { button.textContent = "Copied"; setTimeout(function () { button.textContent = "Copy"; }, 1600); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () {});
    });
  }
  copier("copy-mcp", "mcp-command");
  copier("copy-prompt", "mcp-prompt");
  if (byId("refused-link")) byId("refused-link").href = reportHref(refused);
  var flagged = (task.annotations || [])[0];
  if (byId("misleading-value")) byId("misleading-value").textContent = flagged ? task.verdict.claims[flagged.claimIndex].quote : "the value";

  // Links can open the page in a given state: ?reveal=1 shows the evidence, ?value=1550.7 selects that quoted value.
  var params = new URLSearchParams(window.location.search);
  if (params.get("still") === "1") document.documentElement.className += " still";
  if (params.get("reveal") === "1") revealButton.click();
  var wanted = params.get("value");
  if (wanted) buttons.some(function (button) { if (button.className.indexOf("quote") === 0 && button.textContent === wanted) { button.click(); return true; } return false; });
})();
