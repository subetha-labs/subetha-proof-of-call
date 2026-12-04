// /hire page. Everything from the server is put into the page with textContent (never as HTML). ENS text records and
// the worker's answer are attacker-controllable text: they are shown as text and never turned into links. The only
// links are explorer links whose shape is checked here again.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var el = function (tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  var SAFE_LINK = /^https:\/\/(sepolia\.app\.ens\.domains\/[a-z0-9.-]{1,255}|sepolia\.etherscan\.io\/(address\/0x[0-9a-fA-F]{40}|block\/[0-9]{1,12})|sepolia\.basescan\.org\/tx\/0x[0-9a-fA-F]{64})$/;
  var link = function (href, text) {
    if (typeof href !== "string" || !SAFE_LINK.test(href)) return null;
    var a = el("a", null, text);
    a.href = href;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    return a;
  };
  var units = function (atomic) {
    if (!/^[0-9]+$/.test(String(atomic))) return String(atomic);
    var text = String(atomic).padStart(7, "0");
    var whole = text.slice(0, -6).replace(/^0+(?=\d)/, "");
    var fraction = text.slice(-6).replace(/0+$/, "");
    return whole + (fraction ? "." + fraction : "") + " test USDC";
  };
  var short = function (hex) { return typeof hex === "string" && hex.length > 14 ? hex.slice(0, 8) + "…" + hex.slice(-6) : String(hex || ""); };

  function send(method, path, body) {
    var init = { method: method, headers: { accept: "application/json" } };
    if (body !== undefined) { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
    return fetch(path, init).then(function (response) {
      return response.json().then(function (data) { return { status: response.status, body: data }; }, function () { return { status: response.status, body: {} }; });
    });
  }
  function showError(node, body) {
    node.hidden = false;
    node.textContent = (body && body.detail ? body.detail : "Something went wrong.") + (body && body.error ? " (" + body.error + ")" : "") + (body && body.retryAfterSeconds ? " Try again in " + body.retryAfterSeconds + " s." : "");
  }

  var info = null;
  var resolvedName = null;

  // ------------------------------------------------------------------ setup
  function renderInfo(data) {
    info = data;
    var status = $("status");
    if (!data.accepting) {
      status.className = "status no";
      status.textContent = data.catalogueUnavailable ? "Hiring is off right now: the witness's catalogue of paid APIs cannot be read (" + data.catalogueUnavailable + "). You can still look names up." : "Hiring is off right now (" + (data.paidWorkOff || "paused") + "). You can still look names up.";
    } else if (data.busy) {
      status.className = "status";
      status.textContent = "One hire is in progress; hires run one at a time. You can look names up meanwhile.";
    } else {
      status.className = "status ok";
      status.textContent = "Ready. Up to " + data.caps.maxCalls + " paid calls per hire, at most " + units(data.caps.totalMaxAtomic) + " per hire, from the team's test funds.";
    }
    if (!$("name").value) $("name").value = data.defaultName;
    $("instruction").textContent = "“" + data.instruction + "”";
    $("caps").textContent = "Fixed caps: at most " + data.caps.maxCalls + " paid calls, " + units(data.caps.perCallMaxAtomic) + " per call including the Router's fee, " + units(data.caps.totalMaxAtomic) + " per hire. The worker can only name an API from this list; it cannot set an amount, a URL or a header.";
    var apis = $("apis");
    apis.textContent = "";
    (data.apis || []).forEach(function (api, index) {
      var label = el("label", "choice");
      var input = el("input");
      input.type = "checkbox"; input.name = "api"; input.value = api.id; input.checked = index < 2;
      input.addEventListener("change", limitApis);
      var span = el("span");
      span.appendChild(el("strong", null, api.id));
      span.appendChild(el("small", null, api.description + " · GET " + api.url + " · the API's own price at most " + units(api.upstreamMaxAtomic)));
      label.appendChild(input); label.appendChild(span);
      apis.appendChild(label);
    });
  }
  function limitApis() {
    var boxes = document.querySelectorAll("input[name=api]");
    var checked = Array.prototype.filter.call(boxes, function (box) { return box.checked; }).length;
    Array.prototype.forEach.call(boxes, function (box) { box.disabled = !box.checked && checked >= (info ? info.caps.maxApis : 2); });
  }

  function fact(list, term, value, extra) {
    list.appendChild(el("dt", null, term));
    var dd = el("dd");
    if (value instanceof Node) dd.appendChild(value); else dd.appendChild(el("span", null, value));
    (extra || []).forEach(function (node) { if (node) { dd.appendChild(document.createTextNode(" ")); dd.appendChild(node); } });
    list.appendChild(dd);
  }
  function untrusted(text) {
    var wrap = el("span", "untrusted");
    wrap.appendChild(el("span", "untrusted-tag", "untrusted text"));
    wrap.appendChild(el("span", "untrusted-body", text));
    return wrap;
  }
  function recordsInto(list, resolution) {
    var records = resolution.records || {};
    var links = resolution.links || {};
    fact(list, "ENS name", el("code", null, resolution.ensName), [link(links.ensApp, "open in the ENS app")]);
    fact(list, "Chain", "Sepolia (chain id " + resolution.chainId + ")");
    fact(list, "Address record (the agent's signing key)", el("code", null, records.address), [link(links.address, "Etherscan")]);
    fact(list, "agent-context", untrusted(records["agent-context"] ? records["agent-context"].text : ""));
    fact(list, "agent-endpoint[mcp]", untrusted(records["agent-endpoint[mcp]"] ? records["agent-endpoint[mcp]"].text : ""));
    fact(list, "agent-endpoint[web]", records["agent-endpoint[web]"] ? untrusted(records["agent-endpoint[web]"].text) : "not set (optional)");
    fact(list, "Pinned block", el("code", null, (resolution.block || {}).number), [link(links.block, "Etherscan")]);
    fact(list, "Block hash", el("code", null, (resolution.block || {}).hash));
    if (resolution.pinnedAddress) fact(list, "Endpoint address used for every request of the hire", el("code", null, resolution.pinnedAddress));
  }

  function resolve(event) {
    event.preventDefault();
    var name = $("name").value.trim();
    $("resolve-error").hidden = true;
    $("resolve").disabled = true;
    $("resolve").textContent = "Reading…";
    send("POST", "/api/hire/resolve", { name: name }).then(function (answer) {
      $("resolve").disabled = false;
      $("resolve").textContent = "Resolve";
      if (answer.status !== 200) { $("resolution").hidden = true; $("hire-form").hidden = true; showError($("resolve-error"), answer.body); return; }
      var body = answer.body;
      var list = $("records");
      list.textContent = "";
      recordsInto(list, body.resolution);
      fact(list, "Sponsored here", body.sponsored ? "yes: the sponsored requester hires this name with team funds" : "no (not_sponsored): sponsor policy, not an ENS failure");
      fact(list, "Operated by SubEtha", body.operatedBySubEtha ? "yes (common operator)" : "not stated by this service");
      $("resolution-note").textContent = body.note + " " + body.whatTheSignatureSays;
      $("resolution").hidden = false;
      resolvedName = body.resolution.ensName;
      $("hire-form").hidden = !body.sponsored || !info || !info.accepting;
      if (!body.sponsored) showError($("resolve-error"), { detail: body.notSponsored });
    }, function () {
      $("resolve").disabled = false;
      $("resolve").textContent = "Resolve";
      showError($("resolve-error"), { detail: "The service could not be reached." });
    });
  }

  function hire(event) {
    event.preventDefault();
    var apis = Array.prototype.filter.call(document.querySelectorAll("input[name=api]"), function (box) { return box.checked; }).map(function (box) { return box.value; });
    $("hire-error").hidden = true;
    if (apis.length === 0) { showError($("hire-error"), { detail: "Choose at least one paid API." }); return; }
    $("hire").disabled = true;
    send("POST", "/api/hire", { name: resolvedName, apis: apis }).then(function (answer) {
      $("hire").disabled = false;
      if (answer.status !== 202) { showError($("hire-error"), answer.body); return; }
      history.pushState(null, "", "/hire/" + answer.body.id);
      follow(answer.body.id);
    }, function () {
      $("hire").disabled = false;
      showError($("hire-error"), { detail: "The service could not be reached." });
    });
  }

  // ------------------------------------------------------------------ the hire
  var MARK = { pass: "✓", done: "✓", paid: "✓", fail: "✗", failed: "✗", refused: "✗", refused_by_router: "✗", no_bundle: "✗", uncertain: "?", not_signed: "–", not_reserved: "–", not_reached: "–", none: "–", pending: "…", running: "…", pending_verdict: "…" };
  function badge(state) {
    var cls = state === "pass" || state === "done" || state === "paid" ? "pass" : state === "fail" || state === "refused" || state === "refused_by_router" || state === "failed" || state === "no_bundle" || state === "uncertain" ? "fail" : state === "running" ? "running" : "none";
    return el("span", "badge " + cls, (MARK[state] || "") + " " + String(state || "").replace(/_/g, " ").toUpperCase());
  }
  function item(list, title, state, notes) {
    var li = el("li", "tl-" + (state || "pending"));
    li.appendChild(badge(state));
    var body = el("div");
    body.appendChild(el("strong", null, title));
    (notes || []).forEach(function (note) { if (note) { var p = el("span", "note"); if (note instanceof Node) p.appendChild(note); else p.textContent = note; body.appendChild(p); } });
    li.appendChild(body);
    list.appendChild(li);
  }
  function inline(parts) {
    var span = el("span");
    parts.forEach(function (part) { if (!part) return; if (span.childNodes.length) span.appendChild(document.createTextNode(" · ")); span.appendChild(part instanceof Node ? part : document.createTextNode(part)); });
    return span;
  }

  function renderPart(part, list, active) {
    var worker = part.worker;
    var steps = part.steps || [];
    var resolveStep = steps[0] || {};
    item(list, worker ? "ENS name resolved at block " + worker.block.number : "Resolving the ENS name", worker ? "done" : resolveStep.state, worker ? [inline([el("code", null, worker.ensName), el("code", null, short(worker.records.address)), link(worker.links.block, "block on Etherscan")])] : [resolveStep.reason ? "Refused: " + resolveStep.reason : null]);
    var challenge = steps[1] || {};
    item(list, "Challenge signed by the name's key", challenge.state, [challenge.expectedSigner ? "Expected signer (address record): " + challenge.expectedSigner : null, challenge.state === "fail" ? "Not signed by the address record: the hire ends here, nothing is paid." : null]);
    (part.calls || []).forEach(function (call) {
      var sub = el("ol", "substeps");
      var row = function (label, step, extra) { var li = el("li"); li.appendChild(badge(step.state)); li.appendChild(el("span", null, label)); (extra || []).forEach(function (node) { if (node) { li.appendChild(document.createTextNode(" ")); li.appendChild(node); } }); sub.appendChild(li); };
      row("Policy check" + (call.policy.reason ? ": " + call.policy.reason : call.policy.totalAtomic ? " · reserved " + units(call.policy.totalAtomic) : ""), call.policy);
      row("Paid" + (call.paid.routerOutcome ? " (" + call.paid.routerOutcome + ")" : ""), call.paid, [link(call.paid.inboundTx, "requester → Router tx"), link(call.paid.outboundTx, "Router's credential → API tx")]);
      row("Witnessed by SubEtha's executor and Verifier" + (call.witnessed.executionState ? " (" + call.witnessed.executionState + ")" : ""), call.witnessed);
      row("Verified" + (call.verified.proofCheckedBy ? " · proof checked by the " + call.verified.proofCheckedBy : "") + (call.verified.reason ? ": " + call.verified.reason : ""), call.verified);
      var overall = call.verified.state === "pass" ? "pass" : call.policy.state === "refused" ? "refused" : call.verified.state === "fail" ? "fail" : active ? "running" : call.verified.state;
      item(list, "Request " + call.seq + ": " + call.apiId + (call.url ? " (GET " + call.url + ")" : ""), overall, [sub]);
    });
    if (active && (!part.calls || part.calls.length === 0) && challenge.state === "pass") item(list, "Waiting for the agent to ask for a paid call", "running", []);
    var answer = part.answer || {};
    if (answer.present) item(list, "Signed answer", answer.signature.valid ? "pass" : "fail", ["Signature checked against the address record " + (answer.signature.checkedAgainst || "") + (answer.signature.valid ? ": valid." : ": not valid (" + (answer.signature.reason || "invalid") + ").")]);
    else if (part.ended || part.refused) item(list, "Hire ended", "none", [part.refused ? "Refused: " + part.refused.reason : "Ended: " + part.ended]);
  }

  function answerCard(node, title, subtitle, part) {
    node.textContent = "";
    node.appendChild(el("h3", null, title));
    if (subtitle) node.appendChild(el("p", "meta", subtitle));
    var answer = part.answer || {};
    if (!answer.present) { node.appendChild(el("p", "meta", part.available === false ? part.detail : "No answer was handed in.")); return; }
    var quote = el("blockquote", "answer-text");
    quote.appendChild(el("span", "untrusted-tag", "the worker's text, untrusted"));
    quote.appendChild(el("span", null, answer.text));
    node.appendChild(quote);
    var marks = el("div", "marks");
    var summary = part.summary || {};
    marks.appendChild(el("span", "badge " + (summary.verifiedCalls > 0 ? "pass" : "none"), (summary.verifiedCalls || 0) + " VERIFIED CALL(S)"));
    marks.appendChild(el("span", "badge paid", (summary.paidCalls || 0) + " PAID (ROUTER CONFIRMED) · " + (summary.reservedCalls || 0) + " RESERVED"));
    marks.appendChild(el("span", "badge " + (summary.matchedQuotes > 0 ? "pass" : "fail"), (summary.matchedQuotes || 0) + " OF " + (summary.claims || 0) + " QUOTES MATCHED"));
    marks.appendChild(el("span", "badge " + (answer.signature && answer.signature.valid ? "pass" : "none"), answer.signature && answer.signature.valid ? "SIGNED BY THE NAME'S KEY" : "NO VALID SIGNATURE"));
    node.appendChild(marks);
    var claims = part.claims || [];
    if (claims.length) {
      var table = el("ul", "claims");
      claims.forEach(function (claim) {
        var li = el("li");
        li.appendChild(el("span", "badge " + (claim.matched ? "pass" : "fail"), claim.matched ? "QUOTE MATCHED" : String(claim.status).replace(/_/g, " ").toUpperCase()));
        var text = el("span");
        text.appendChild(el("span", null, claim.text));
        text.appendChild(el("small", "meta", " quote “" + claim.quote + "” from call " + claim.callNumber));
        li.appendChild(text);
        table.appendChild(li);
      });
      node.appendChild(table);
    }
    if (part.spending && part.spending.fromRequesterLedger) node.appendChild(el("p", "meta", "Requester's ledger: " + units(part.spending.committedAtomic) + " over " + part.spending.reservedCalls + " reserved call(s). " + (part.spending.note || "")));
  }

  var timer = null;
  function follow(id) {
    $("hire-run").hidden = false;
    if (timer) clearTimeout(timer);
    var tick = function () {
      send("GET", "/api/hire/" + id).then(function (answer) {
        if (answer.status !== 200) { $("run-meta").textContent = "This hire could not be read (" + (answer.body.error || answer.status) + ")."; return; }
        render(answer.body);
        if (answer.body.state !== "done") timer = setTimeout(tick, 2000);
      }, function () { timer = setTimeout(tick, 5000); });
    };
    tick();
  }

  function render(view) {
    if (view.withheld) { $("run-meta").textContent = view.detail; return; }
    var done = view.state === "done";
    $("run-tag").textContent = done ? "HIRE · FINISHED" : "LIVE HIRE · " + String(view.phase || "running").toUpperCase();
    $("run-title").textContent = (done ? "Hired " : "Hiring ") + view.name;
    $("run-meta").textContent = "Hire " + view.id + " · started " + view.createdAt + " · " + view.requester.label + " (operated by " + view.requester.operatedBy + ")" + (view.interrupted ? " · " + view.interrupted : "");
    // The records THIS hire used: resolved afresh when it started (not the look-up above, which may be older).
    var records = $("hire-records");
    records.textContent = "";
    if (view.hire && view.hire.worker) {
      recordsInto(records, view.hire.worker);
      fact(records, "Operated by SubEtha", view.hire.worker.operatedBySubEtha ? "yes (common operator)" : "not stated by this service");
      $("hire-records-box").hidden = false;
    } else $("hire-records-box").hidden = true;
    var list = $("timeline");
    list.textContent = "";
    renderPart(view.hire || {}, list, !done && view.phase === "main");
    var contrast = view.contrast || {};
    var showContrast = done || contrast.kind === "ens";
    // Before the side-by-side comparison is shown, the answer is shown on its own.
    var outcome = $("outcome");
    outcome.hidden = showContrast || !(view.hire && (view.hire.answer || {}).present);
    if (!outcome.hidden) {
      outcome.textContent = "";
      var card = el("div", "panel");
      answerCard(card, "The agent's answer", "Hired by its ENS name " + view.name + ".", view.hire);
      outcome.appendChild(card);
    }
    if (showContrast) {
      $("contrast-section").hidden = false;
      // Router-confirmed payments only: zero confirmations is not a statement that nothing was paid.
      var hiredSummary = (view.hire || {}).summary;
      answerCard($("compare-hired"), "Hired agent", view.name + (hiredSummary ? " · " + hiredSummary.paidCalls + " Router-confirmed paid call(s) under the mandate" : ""), view.hire || {});
      answerCard($("compare-nocall"), contrast.kind === "ens" && contrast.worker ? "No-call worker · " + contrast.worker.ensName : "No-call worker", contrast.label, contrast);
    }
    var links = $("run-links");
    links.textContent = "As JSON: ";
    var a = el("a", null, "/api/hire/" + view.id);
    a.href = "/api/hire/" + view.id;
    links.appendChild(a);
  }

  // ------------------------------------------------------------------ start
  $("resolve-form").addEventListener("submit", resolve);
  $("hire-form").addEventListener("submit", hire);
  send("GET", "/api/hire").then(function (answer) {
    if (answer.status !== 200) { $("status").className = "status no"; $("status").textContent = "/hire is not available on this service."; return; }
    renderInfo(answer.body);
    var match = /^\/hire\/([0-9a-f]{24})$/.exec(location.pathname);
    if (match) follow(match[1]);
  }, function () { $("status").className = "status no"; $("status").textContent = "The service could not be reached."; });
})();
