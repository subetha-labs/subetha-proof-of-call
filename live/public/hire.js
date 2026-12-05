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
  // Links to this site's own hire pages only (shape checked again here).
  var HIRE_PAGE = /^\/hire\/[0-9a-f]{24}$/;
  var hireLink = function (href, text) {
    if (typeof href !== "string" || !HIRE_PAGE.test(href)) return null;
    var a = el("a", null, text);
    a.href = href;
    return a;
  };
  function cmd(text) { return el("pre", "cmd", text); }

  // ------------------------------------------------------------------ recent hires and the directory
  function showWatch(body) {
    var node = $("hire-watch");
    node.textContent = "";
    var watch = body && body.watch;
    var a = watch && watch.links ? hireLink(watch.links.page, watch.state === "running" ? "Watch the hire running now (" + watch.name + ")" : "Watch the last live hire (" + watch.name + ", " + watch.createdAt + ")") : null;
    node.hidden = !a;
    if (a) { node.appendChild(a); node.appendChild(document.createTextNode(" — the same record a new hire would give you.")); }
  }
  function loadRecent() {
    send("GET", "/api/hires").then(function (answer) {
      if (answer.status !== 200 || !answer.body || !Array.isArray(answer.body.hires)) return;
      var list = $("recent");
      list.textContent = "";
      answer.body.hires.forEach(function (entry) {
        var li = el("li");
        var r = entry.result;
        // result.verifiedCalls and result.reservedCalls count the whole hire: for a nested hire the agent's own calls
        // plus its sub-worker's, each verified by the requester itself (the agent's own are under result.own).
        var verified = r ? r.verifiedCalls || 0 : 0;
        var bySub = r && r.tree && r.tree.subWorkerVerifiedCalls > 0 ? " (" + r.tree.subWorkerVerifiedCalls + " by its sub-worker)" : "";
        // The badge is the server's decision (result.badge: every reserved call of the hire verified, records
        // complete); the count beside it never decides it.
        var allVerified = !!r && r.badge === "VERIFIED" && r.allCallsVerified === true;
        li.appendChild(el("span", "badge " + (entry.state === "running" ? "running" : allVerified ? "pass" : "none"), entry.state === "running" ? "RUNNING" : allVerified ? "VERIFIED" : "FINISHED"));
        var a = hireLink(entry.links && entry.links.page, entry.name);
        if (a) li.appendChild(a); else li.appendChild(el("span", null, entry.name));
        li.appendChild(el("small", "meta", " · " + entry.createdAt + " · " + (entry.nested ? "nested hire · " : "") + (entry.apis || []).join(", ") + (r ? " · " + verified + " verified call(s)" + bySub + ", " + r.matchedQuotes + " of " + r.claims + " quotes matched" + (r.answerSigned ? ", answer signed by the name's key" : "") + (r.interrupted ? ", interrupted" : "") : " · " + (entry.phase || "running"))));
        list.appendChild(li);
      });
      $("recent-box").hidden = answer.body.hires.length === 0;
    }, function () { /* the list is optional */ });
  }
  function loadDirectory() {
    if (!info || !info.directory || !info.directory.enabled) return;
    $("directory-parent").textContent = info.directory.parent;
    $("directory-box").hidden = false;
    $("directory-meta").textContent = "Reading the chain…";
    send("GET", "/api/hire/directory").then(function (answer) {
      var body = answer.body || {};
      $("directory-how").textContent = body.how || "";
      var list = $("directory");
      list.textContent = "";
      (body.names || []).forEach(function (entry) {
        var li = el("li");
        li.appendChild(el("span", "badge " + (entry.status === "sponsored" ? "pass" : "none"), entry.status === "sponsored" ? "SPONSORED" : entry.status === "not_sponsored" ? "NOT SPONSORED" : "NO AGENT RECORDS"));
        li.appendChild(el("code", null, entry.name));
        li.appendChild(el("small", "meta", entry.status === "sponsored" ? " · has agent records · sponsored: can be hired here" : entry.status === "not_sponsored" ? " · has agent records · not sponsored: shown, not hired with team funds" : " · no agent records (" + (entry.reason || "not an agent") + ")"));
        var ens = link(entry.links && entry.links.ensApp, "ENS app");
        if (ens) { li.appendChild(document.createTextNode(" ")); li.appendChild(ens); }
        if (entry.agent) {
          var use = el("button", "linklike", "Use this name");
          use.type = "button";
          use.addEventListener("click", function () { $("name").value = entry.name; $("name").focus(); });
          li.appendChild(document.createTextNode(" "));
          li.appendChild(use);
          var facts = el("div", "meta");
          facts.appendChild(el("span", null, "address record "));
          facts.appendChild(el("code", null, entry.address));
          facts.appendChild(el("span", null, " · agent-context: "));
          facts.appendChild(untrusted(entry.agentContext ? entry.agentContext.text : ""));
          li.appendChild(facts);
        }
        if (entry.checkIt) {
          var details = el("details");
          details.appendChild(el("summary", null, "Read these records yourself"));
          details.appendChild(el("p", "meta", entry.checkIt.note));
          if (entry.checkIt.rpcCheck) details.appendChild(cmd(entry.checkIt.rpcCheck));
          details.appendChild(cmd(entry.checkIt.cast.address));
          details.appendChild(cmd(entry.checkIt.cast.agentContext));
          details.appendChild(cmd(entry.checkIt.cast.agentEndpointMcp));
          details.appendChild(cmd(entry.checkIt.viem));
          li.appendChild(details);
        }
        list.appendChild(li);
      });
      var skipped = body.skipped || {};
      $("directory-meta").textContent = body.available === false
        ? "The directory could not be read right now (" + (body.reason || "unavailable") + ")."
        : "Subregistry " + (body.subregistry || "") + ", events read from block " + body.scannedFromBlock + " through " + body.scannedThroughBlock + (body.complete ? "" : " (older blocks still being read)") + ". Not listed: " + (skipped.invalidLabels || 0) + " label(s) this page does not accept, " + (skipped.notRegistered || 0) + " no longer registered, " + (skipped.beyondLimit || 0) + " beyond the list's limit" + (skipped.notYetChecked ? ", " + skipped.notYetChecked + " not checked yet" : "") + ".";
    }, function () { $("directory-meta").textContent = "The directory could not be read right now."; });
  }

  function renderCheck(view) {
    var signed = view.hire && view.hire.signedTexts;
    var check = view.independentCheck || {};
    var box = $("check");
    box.textContent = "";
    $("check-box").hidden = !signed;
    if (!signed) return;
    $("check-what").textContent = check.what || "";
    var facts = el("dl", "facts");
    fact(facts, "Expected signer (the ENS address record)", el("code", null, signed.signer), [el("span", "meta", "read at block " + signed.ensBlock)]);
    ["acceptance", "answer"].forEach(function (key) {
      var entry = signed[key];
      if (!entry) return;
      fact(facts, "Exact " + key + " text signed (EIP-191)", entry.text === null ? el("span", null, entry.detail || "not available") : cmd(entry.text));
      fact(facts, key + " signature", el("code", null, entry.signature), [el("span", "meta", entry.validByRequester ? "the requester found it valid" : "the requester found it NOT valid")]);
    });
    box.appendChild(facts);
    if (check.cast) { box.appendChild(el("p", "meta", "With cast and jq:")); box.appendChild(cmd(check.cast.join("\n"))); }
    if (check.viem) { box.appendChild(el("p", "meta", "With viem (npm i viem):")); box.appendChild(cmd(check.viem)); }
    if (check.answerText) box.appendChild(el("p", "meta", check.answerText));
    // The ENS one-liner, after a first line that stops with a plain message when SEPOLIA_RPC is not set.
    var ensCmd = function (ens) { return cmd((ens.rpcCheck ? ens.rpcCheck + "\n" : "") + ens.cast.address); };
    if (check.ens) {
      box.appendChild(el("p", "meta", "Then read the address record yourself. " + check.ens.note));
      box.appendChild(ensCmd(check.ens));
    }
    // A nested hire: the same checks for each sub-worker, with its own signer and its own name.
    (check.subWorkers || []).forEach(function (sub) {
      box.appendChild(el("p", "meta", "Sub-worker " + (sub.ensName || sub.index) + " (" + sub.signedTexts + "), after the curl line above:"));
      if (sub.cast) box.appendChild(cmd(sub.cast.join("\n")));
      if (sub.ens && sub.ens.cast) box.appendChild(ensCmd(sub.ens));
    });
    if (check.scope) box.appendChild(el("p", "meta", check.scope));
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
    // What the operator says runs each worker it operates (its statement; the requester cannot check it).
    var declared = (data.operatorNotes && data.operatorNotes.notes) || [];
    if (declared.length) $("worker-kinds").textContent = "On this service the operator declares: " + declared.map(function (entry) { return entry.name + ": " + entry.text; }).join("; ") + ". This is the operator's statement; the requester cannot check it.";
    $("instruction").textContent = "“" + data.instruction + "”";
    // The execution mode of this page's hires, in the service's own words (HIRE_DISCLOSURES.mode).
    if (data.disclosures && typeof data.disclosures.mode === "string") $("mode-disclosure").textContent = data.disclosures.mode;
    $("caps").textContent = "Fixed caps: at most " + data.caps.maxCalls + " paid calls, " + units(data.caps.perCallMaxAtomic) + " per call including the Router's fee, " + units(data.caps.totalMaxAtomic) + " per hire. The worker can only name an API from this list; it cannot set an amount, a URL or a header.";
    // The nested option (variant D): shown only when the service has it on.
    var nested = data.delegated;
    $("nested-box").hidden = !(nested && nested.enabled);
    if (nested && nested.enabled) {
      var budget = nested.childBudget || {};
      $("nested-how").textContent = " Sub-worker from: " + (nested.childNames || []).join(", ") + " · the fixed task asks for a sub-worker budget of " + budget.maxCalls + " paid call(s), " + units(budget.totalMaxAtomic) + " (a target the agent sets; what the requester enforces is this hire's caps, on every payment of the agent and the sub-worker together). " + (nested.how || "");
      $("nested-note").textContent = (nested.realRun || "") + (nested.available ? "" : " Not available on this service right now.") + " Nested hires start with: " + (nested.rootNames || []).join(", ") + ". The task then is: “" + nested.instruction + "”";
      $("nested").disabled = !nested.available;
    }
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
    // The operator's own statement of what runs behind this name, with its fixed label (never a checked fact).
    if (resolution.operatorNote && resolution.operatorNote.text) fact(list, "What runs this worker (the operator's statement)", resolution.operatorNote.text, [el("span", "meta", resolution.operatorNote.label)]);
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
    var body = { name: resolvedName, apis: apis };
    if (!$("nested-box").hidden && $("nested").checked) body.delegated = true;
    send("POST", "/api/hire", body).then(function (answer) {
      $("hire").disabled = false;
      if (answer.status !== 202) { showError($("hire-error"), answer.body); showWatch(answer.body); return; }
      $("hire-watch").hidden = true;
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

  // The payment step's label. A paid call says "Paid" and nothing else: the Router's raw answer to the purchase
  // (paid.routerPurchaseOutcome, "awaiting_session" for every paid private purchase) stays in the JSON with its
  // meaning. For a call that is not shown as paid, the recorded answer is the reason, so it is printed.
  function paidLabel(paid) {
    if (!paid || paid.state === "paid") return "Paid";
    var code = paid.routerPurchaseOutcome || paid.routerOutcome;
    return "Payment" + (code && code !== "awaiting_session" ? " · the Router's answer to the purchase: " + String(code).replace(/_/g, " ") : "");
  }
  // The digest of the response the requester decrypted itself, for a call it verified.
  function responseHash(call) {
    if (!call || typeof call.responseSha256 !== "string" || !/^[0-9a-f]{64}$/.test(call.responseSha256)) return null;
    var span = el("span", "meta", "proven response" + (typeof call.responseBytes === "number" ? " (" + call.responseBytes + " bytes)" : "") + ", sha256 ");
    span.appendChild(el("code", null, call.responseSha256));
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
      row(paidLabel(call.paid), call.paid, [link(call.paid.inboundTx, "requester → Router tx"), link(call.paid.outboundTx, "Router's credential → API tx")]);
      row("Witnessed by SubEtha's executor and Verifier" + (call.witnessed.executionState ? " (" + call.witnessed.executionState + ")" : ""), call.witnessed);
      row("Verified" + (call.verified.proofCheckedBy ? " · proof checked by the " + call.verified.proofCheckedBy : "") + (call.verified.reason ? ": " + call.verified.reason : ""), call.verified, [responseHash(call)]);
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
    // A nested hire: the headline counts the whole hire (summary.tree: the agent's own calls plus its sub-worker's,
    // each verified by the requester itself); the agent's own figures follow in words.
    var tree = summary.tree;
    var sub = (tree && tree.subWorkers) || {};
    var total = tree || summary;
    marks.appendChild(el("span", "badge " + (total.verifiedCalls > 0 ? "pass" : "none"), (total.verifiedCalls || 0) + " VERIFIED CALL(S)" + (tree && sub.verifiedCalls > 0 ? " · " + sub.verifiedCalls + " BY ITS SUB-WORKER" : "")));
    marks.appendChild(el("span", "badge paid", (total.paidCalls || 0) + " PAID (ROUTER CONFIRMED) · " + (total.reservedCalls || 0) + " RESERVED"));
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
        text.appendChild(el("small", "meta", " quote “" + claim.quote + "” from " + (claim.source === "sub_worker_call" ? "sub-worker " + short(claim.childTaskId) + " call " : "call ") + claim.callNumber));
        li.appendChild(text);
        table.appendChild(li);
      });
      node.appendChild(table);
    }
    if (tree) {
      var own = tree.own || {};
      node.appendChild(el("p", "meta", "Whole hire, from the requester's own records: " + (tree.verifiedCalls || 0) + " verified call(s), " + (tree.paidCalls || 0) + " paid, " + units(tree.committedAtomic) + " committed over " + (tree.reservedCalls || 0) + " reserved call(s). The agent itself: " + (own.verifiedCalls || 0) + " verified of " + (own.reservedCalls || 0) + " reserved. Its sub-worker(s): " + (sub.verifiedCalls || 0) + " verified of " + (sub.reservedCalls || 0) + " reserved, each paid for and verified by the requester itself." + (tree.inProgress ? " The hire is still in progress: these totals are provisional." : tree.complete === false ? " These totals are NOT complete: some of the requester's records of this hire could not be read or disagree, so a figure may be missing calls or spending." : "")));
    } else if (part.spending && part.spending.fromRequesterLedger) node.appendChild(el("p", "meta", "Requester's ledger: " + units(part.spending.committedAtomic) + " over " + part.spending.reservedCalls + " reserved call(s). " + (part.spending.note || "")));
  }

  // ------------------------------------------------------------------ the nested hire (variant D)
  function claimsList(claims) {
    var list = el("ul", "claims");
    (claims || []).forEach(function (claim) {
      var li = el("li");
      li.appendChild(el("span", "badge " + (claim.matched ? "pass" : "fail"), claim.matched ? "QUOTE MATCHED" : String(claim.status).replace(/_/g, " ").toUpperCase()));
      var text = el("span");
      text.appendChild(el("span", null, claim.text));
      text.appendChild(el("small", "meta", " quote “" + claim.quote + "” from call " + claim.callNumber));
      li.appendChild(text);
      list.appendChild(li);
    });
    return list;
  }
  function usage(used, caps) {
    return "used " + units(used.consumedAtomic) + " of " + units(caps.totalAtomic) + " · " + used.calls + " of " + caps.maxCalls + " call(s) · at most " + units(caps.perCallAtomic) + " per call";
  }
  function renderTree(d, active) {
    var box = $("tree");
    box.textContent = "";
    $("tree-box").hidden = false;
    $("tree-how").textContent = (d.how || "") + " " + (d.realRun || "");
    if (!d.available) { box.appendChild(el("p", "meta", d.detail || "No sub-worker yet.")); return; }
    // Budget tree: usage against caps for every node, from the requester's journal.
    var nodes = (d.tree && d.tree.nodes) || [];
    if (nodes.length) {
      box.appendChild(el("h4", null, "Budget tree (the requester checks every node of the path before each signature)"));
      var list = el("ul", "tree-nodes");
      nodes.forEach(function (node) {
        var li = el("li", node.role === "root" ? "tree-root" : "tree-sub");
        li.appendChild(el("span", "badge " + (node.role === "root" ? "paid" : "none"), node.role === "root" ? "ROOT" : "SUB-WORKER"));
        li.appendChild(el("code", null, short(node.taskId)));
        li.appendChild(el("span", "meta", " " + usage(node.used, node.caps) + (node.role === "root" ? " · " + node.used.children + " sub-worker(s)" : "")));
        list.appendChild(li);
      });
      box.appendChild(list);
    } else if (d.tree === null) box.appendChild(el("p", "meta", "The budget journal could not be read."));
    (d.children || []).forEach(function (child) {
      var card = el("article", "tree-child");
      card.appendChild(el("h4", null, "Sub-worker " + child.ensName));
      card.appendChild(el("p", "meta", "Asked for by the agent at its request " + child.parentSeq + " · task " + child.childTaskId + " · " + String(child.status).replace(/_/g, " ") + (child.reason ? " (" + child.reason + ")" : "")));
      var facts = el("dl", "facts");
      if (child.worker) recordsInto(facts, child.worker);
      else if (child.snapshot) {
        fact(facts, "Address record when hired", el("code", null, child.snapshot.address || "not resolved"), [link(child.snapshot.links && child.snapshot.links.address, "Etherscan")]);
        fact(facts, "Read at block", el("code", null, child.snapshot.block || ""), [link(child.snapshot.links && child.snapshot.links.block, "Etherscan")]);
      } else fact(facts, "ENS snapshot", "not resolved (no identity is invented)");
      fact(facts, "Signature checks (attribution only)", inline([
        el("span", "badge " + (child.attribution.acceptanceValid ? "pass" : "none"), child.attribution.acceptanceValid ? "ACCEPTANCE SIGNED" : "ACCEPTANCE NOT SIGNED"),
        el("span", "badge " + (child.attribution.answerSignatureValid ? "pass" : "none"), child.attribution.answerSignatureValid ? "ANSWER SIGNED" : "ANSWER NOT SIGNED"),
        child.attribution.meaning,
      ]));
      var budget = child.budget || {};
      fact(facts, "Budget (charged to the root too)", usage(budget.used, budget.caps) + (budget.withinConfigured === false ? " · larger than this page's sub-worker budget (still inside the root's caps)" : ""));
      card.appendChild(facts);
      var calls = el("ol", "timeline");
      (child.calls || []).forEach(function (call) {
        var sub = el("ol", "substeps");
        var row = function (label, step, extra) { if (!step) return; var li = el("li"); li.appendChild(badge(step.state)); li.appendChild(el("span", null, label)); (extra || []).forEach(function (node) { if (node) { li.appendChild(document.createTextNode(" ")); li.appendChild(node); } }); sub.appendChild(li); };
        if (call.policy) row("Policy and tree check" + (call.policy.totalAtomic ? " · reserved " + units(call.policy.totalAtomic) : ""), call.policy);
        if (call.paid) row(paidLabel(call.paid), call.paid, [link(call.paid.inboundTx, "requester → Router tx"), link(call.paid.outboundTx, "Router's credential → API tx")]);
        if (call.witnessed) row("Witnessed" + (call.witnessed.executionState ? " (" + call.witnessed.executionState + ")" : ""), call.witnessed);
        row("Verified by the requester" + (call.verified && call.verified.reason ? ": " + call.verified.reason : ""), call.verified, [responseHash(call)]);
        var overall = call.verified && call.verified.state === "pass" ? "pass" : call.verified && call.verified.state === "fail" ? "fail" : active ? "running" : (call.verified || {}).state;
        item(calls, "Sub-worker call " + call.callNumber + (call.url ? " (GET " + call.url + ")" : ""), overall, [sub]);
      });
      if (!(child.calls || []).length) item(calls, "No paid call", child.status === "running" && active ? "running" : "none", []);
      card.appendChild(calls);
      if (child.answer && child.answer.present) {
        var quote = el("blockquote", "answer-text");
        quote.appendChild(el("span", "untrusted-tag", "the sub-worker's text, untrusted"));
        quote.appendChild(el("span", null, child.answer.text));
        card.appendChild(quote);
      }
      if ((child.claims || []).length) card.appendChild(claimsList(child.claims));
      if ((child.problems || []).length) card.appendChild(el("p", "error", "Records that disagree: " + child.problems.join(", ")));
      box.appendChild(card);
    });
    if ((d.refusedHires || []).length) {
      box.appendChild(el("h4", null, "Refused hires"));
      var refused = el("ul", "claims");
      d.refusedHires.forEach(function (entry) {
        var li = el("li");
        li.appendChild(el("span", "badge fail", "REFUSED"));
        li.appendChild(el("span", null, "request " + entry.seq + ": " + entry.reason + ". " + entry.note));
        refused.appendChild(li);
      });
      box.appendChild(refused);
    }
    var cited = d.citedSubWorkerCalls || { claims: 0, matched: 0 };
    box.appendChild(el("p", "meta", "The agent's claims citing sub-worker calls: " + cited.matched + " of " + cited.claims + " matched a response the requester verified itself. " + (d.attribution || "")));
    if ((d.problems || []).length) box.appendChild(el("p", "error", "Records that disagree: " + d.problems.join(", ")));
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
        else loadRecent();
      }, function () { timer = setTimeout(tick, 5000); });
    };
    tick();
  }

  function render(view) {
    if (view.withheld) { $("run-meta").textContent = view.detail; return; }
    var done = view.state === "done";
    // "All calls verified" is the server's decision (view.verification), never computed here.
    var verification = view.verification || {};
    $("run-tag").textContent = done ? "HIRE · FINISHED" + (verification.allCallsVerified === true ? " · ALL " + verification.reservedCalls + " RESERVED CALL(S) VERIFIED" : verification.reservedCalls > 0 ? " · " + (verification.verifiedCalls || 0) + " OF " + verification.reservedCalls + " RESERVED CALL(S) VERIFIED" + (verification.recordsComplete === false ? " · RECORDS INCOMPLETE" : "") : "") :"LIVE HIRE · " + String(view.phase || "running").toUpperCase();
    $("run-title").textContent = (done ? "Hired " : "Hiring ") + view.name;
    $("run-meta").textContent = "Hire " + view.id + " · started " + view.createdAt + " · " + view.requester.label + " (operated by " + view.requester.operatedBy + ")" + (view.executionMode && view.executionMode.label ? " · " + view.executionMode.label : "") + (view.interrupted ? " · " + view.interrupted : "");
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
    var nested = view.mode === "nested" && view.delegated;
    if (nested) renderTree(view.delegated, !done && view.phase === "main"); else $("tree-box").hidden = true;
    var contrast = view.contrast || {};
    // A nested hire runs no no-call contrast: its answer is shown on its own.
    var showContrast = !nested && (done || contrast.kind === "ens");
    $("contrast-section").hidden = !showContrast;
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
    renderCheck(view);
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
    loadDirectory();
    loadRecent();
    var match = /^\/hire\/([0-9a-f]{24})$/.exec(location.pathname);
    if (match) follow(match[1]);
  }, function () { $("status").className = "status no"; $("status").textContent = "The service could not be reached."; });
})();
