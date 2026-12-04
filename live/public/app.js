// Live demo page. Everything from the server is put into the page with textContent (never as HTML): the worker's
// report and the API's values are untrusted text.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var el = function (tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  var SCENARIO_NAMES = { verified: "The worker calls the API it was hired to call", "skipped-api": "The worker returns a report without calling the API", refused: "The worker asks to be paid for a different API" };
  var units = function (atomic) {
    if (!/^[0-9]+$/.test(String(atomic))) return String(atomic);
    var text = String(atomic).padStart(7, "0");
    var whole = text.slice(0, -6).replace(/^0+(?=\d)/, "");
    var fraction = text.slice(-6).replace(/0+$/, "");
    return whole + (fraction ? "." + fraction : "") + " test USDC";
  };
  var time = function (iso) { try { return new Date(iso).toISOString().replace("T", " ").slice(0, 19) + " UTC"; } catch (e) { return String(iso); } };
  var link = function (href, text) { var a = el("a", null, text); a.href = href; a.rel = "noopener"; return a; };

  var source = null;
  var poll = null;
  var stop = function () { if (source) { source.close(); source = null; } if (poll) { clearInterval(poll); poll = null; } };

  function getJson(path) {
    return fetch(path, { headers: { accept: "application/json" } }).then(function (response) {
      return response.json().then(function (body) { return { status: response.status, body: body }; });
    });
  }

  function renderStatus(status) {
    var node = $("status");
    var queue = status.queued > 0 ? " " + status.queued + " waiting." : "";
    if (!status.acceptingRuns) { node.textContent = "New runs are paused by the operator. Earlier runs can still be read."; node.className = "status no"; }
    else if (status.paidRunsOff) { node.textContent = (status.paidRunsOff === "paid_runs_paused" ? "Paid runs are paused by the service until an operator has looked at recent failed runs." : "Paid runs are off: the service cannot account for its spending right now.") + " The “different API” scenario still runs (it costs nothing)."; node.className = "status no"; }
    else if (!status.paidRunsPossible) { node.textContent = "Today's test budget for paid runs is used up. The “different API” scenario still runs (it costs nothing)."; node.className = "status no"; }
    else { node.textContent = "Ready. Paid runs use the team's test funds (" + units(status.remainingTodayAtomic) + " left today)." + (status.paidRunTakes ? " A paid run takes " + status.paidRunTakes + "." : "") + (status.running ? " One run is in progress." : "") + queue; node.className = "status ok"; }
    var apis = $("apis");
    if (!apis.firstChild) {
      status.apis.forEach(function (api, index) {
        var label = el("label", "choice");
        var input = el("input");
        input.type = "radio"; input.name = "api"; input.value = api.key; input.checked = index === 0;
        var span = el("span");
        span.appendChild(el("strong", null, "GET " + api.url));
        span.appendChild(el("small", null, api.label + ". Mandate cap for the call: " + units(api.perCallMaxAtomic) + "."));
        label.appendChild(input); label.appendChild(span);
        apis.appendChild(label);
      });
    }
  }

  function checkList(title, checks) {
    var wrap = el("div");
    wrap.appendChild(el("h3", null, title));
    var list = el("ul");
    checks.forEach(function (check) {
      var item = el("li");
      item.appendChild(el("span", null, check.name));
      // A check that could not be made (no proof bundle, so no session) is neither a pass nor a fail.
      if (check.evaluated === false) { item.className = "unevaluated"; item.appendChild(el("span", "badge none", "NOT EVALUATED")); item.title = check.note || "not evaluated: no proof bundle"; }
      else item.appendChild(el("span", "badge " + (check.pass ? "pass" : "fail"), check.pass ? "PASS" : "FAIL"));
      list.appendChild(item);
    });
    wrap.appendChild(list);
    return wrap;
  }

  function fact(list, term, node) {
    list.appendChild(el("dt", null, term));
    var dd = el("dd");
    if (typeof node === "string") dd.textContent = node; else dd.appendChild(node);
    list.appendChild(dd);
  }

  function renderResult(run) {
    var box = $("result");
    box.textContent = "";
    var result = run.result;
    if (!result) { box.hidden = true; return; }
    box.hidden = false;
    var known = result.payment || (result.paid ? "unknown" : "none");
    // The same marks as on the front page and in the reports, one fixed meaning each. None says an answer is right.
    var marks = el("p", "marks");
    if (result.outcome === "refused_before_payment") marks.appendChild(el("span", "badge refusedmark", "REFUSED BEFORE PAYMENT"));
    else {
      if (known === "settlement_confirmed") marks.appendChild(el("span", "badge paid", "PAYMENT RECORDED"));
      else if (known === "signed") marks.appendChild(el("span", "badge paid", "PAYMENT SIGNED"));
      else if (known === "unknown") marks.appendChild(el("span", "badge none", "PAYMENT STATUS UNKNOWN"));
      if (result.outcome === "verified") marks.appendChild(el("span", "badge pass", "CALL VERIFIED"));
      else if (result.outcome === "not_verified") marks.appendChild(el("span", "badge fail", "CALL NOT VERIFIED"));
    }
    if (marks.firstChild) box.appendChild(marks);
    box.appendChild(el("p", "headline " + result.outcome, result.headline));
    // What is said about the requester's payment follows result.payment, never the outcome alone.
    var NOT_VERIFIED = {
      none: "Nothing shows that the API was called, so the call remains unverified. The requester signed no payment.",
      signed: "The requester signed a payment for the Router (no transaction reference was obtained for it), but nothing shows that the API was called, so the call remains unverified. The amount counts against the budget.",
      settlement_confirmed: "The requester's payment to the Router was settled, but nothing shows that the API was called, so the call remains unverified. The amount counts against the budget.",
      unknown: "Nothing shows that the API was called, so the call remains unverified. Whether the requester's payment went through could not be established; the amount stays counted against the budget."
    };
    var lines = {
      refused_before_payment: "The requester compared the API the worker asked for with the mandate and refused. It signed nothing, asked the Router for nothing, and no funds moved.",
      verified: "The Router's zkTLS Verifier witnessed the session, and the requester decrypted the proven response with its own key. The worker's report text is not an input to this verdict.",
      not_verified: NOT_VERIFIED[known] || NOT_VERIFIED.unknown,
      failed: run.withheld ? "This service withheld the details of this run: its record did not pass the check that runs before anything is stored or shown. The payment status below is still the real one." : {
        none: "The run stopped before the requester signed any payment. Nothing was paid.",
        signed: "The run stopped after the requester had signed a payment for the Router. No settlement transaction is recorded here; the amount counts as spent.",
        settlement_confirmed: "The run stopped after the requester's payment to the Router was settled. The amount counts as spent.",
        unknown: "The run stopped at a point where this service cannot tell whether a payment was signed. The amount stays counted as spent."
      }[result.payment || (result.paid ? "unknown" : "none")]
    };
    var PAYMENT = {
      none: "none: the requester signed nothing",
      signed: "signed by the requester. No transaction reference was obtained; settlement status unknown",
      settlement_confirmed: "settled (the Router reported the transaction below)",
      unknown: "unknown: the run broke before this could be established; the amount stays counted as spent"
    };
    box.appendChild(el("p", null, lines[result.outcome] || ""));
    if (result.outcome === "verified") box.appendChild(el("p", "limit-line", "This says the call happened. It does not say the worker's report is right."));
    if (result.outcome === "not_verified") box.appendChild(el("p", "limit-line", "This says nothing shows the call happened. It does not say the worker's report is wrong."));
    if (result.reason) { var reason = el("p", "meta", "Recorded reason: "); reason.appendChild(el("code", null, result.reason)); box.appendChild(reason); }
    if (result.routerChecks && result.requesterChecks) {
      var grid = el("div", "checks");
      grid.appendChild(checkList("Checked by the Router's zkTLS Verifier", result.routerChecks));
      grid.appendChild(checkList("Checked by the requester itself", result.requesterChecks));
      box.appendChild(grid);
    }
    var facts = el("dl", "facts");
    if (result.workerReport) fact(facts, "Worker's report (untrusted text)", result.workerReport);
    if (result.amounts) fact(facts, result.outcome === "verified" ? "Paid for this call" : "Counted against the budget", units(result.amounts.total) + ": " + units(result.amounts.upstream) + " for the API, " + units(result.amounts.routerFee) + " Router fee. The Router's fee is a flat amount per purchase, set by the Router's operator; the requester pays it on top of the API's price.");
    if (result.paymentId) fact(facts, "Payment id", el("code", null, result.paymentId));
    var payment = result.payment || (result.paid ? "unknown" : "none");
    fact(facts, "Requester's payment", PAYMENT[payment] || payment);
    if (result.inboundTxUrl) fact(facts, "Requester → Router", link(result.inboundTxUrl, result.inboundTx));
    if (payment !== "none") fact(facts, "Router's credential → API", result.outboundTxUrl ? link(result.outboundTxUrl, result.outboundTx) : "No transaction reference was obtained; payment status unknown");
    if (payment === "none") fact(facts, "Transactions", "none: nothing was signed");
    if (result.tlsMode) fact(facts, "zkTLS mode", result.tlsMode);
    if (result.responseSha256) fact(facts, "Proven response", (result.responseBytes || "?") + " bytes, sha256 " + result.responseSha256);
    if (result.responsePath) {
      fact(facts, "Proven response body", link(result.responsePath, "Open the exact bytes the requester decrypted"));
      fact(facts, "Check the digest yourself", "curl -s " + location.origin + result.responsePath + " | shasum -a 256   (must print the sha256 above)");
    }
    if (result.budget) fact(facts, "Budget of this mandate", units(result.budget.consumed) + " spent of " + units(result.budget.totalMax) + "; " + result.budget.verifiedCalls + " verified of " + result.budget.paidCalls + " paid call(s)");
    if (result.reportPath) fact(facts, "Requester's report", link(result.reportPath, "Open the report page for this run"));
    box.appendChild(facts);
  }

  function renderRun(view) {
    var run = view.run;
    var section = $("run");
    section.hidden = false;
    section.className = run.result ? run.result.outcome : "";
    $("live-tag").textContent = run.state === "done" ? "LIVE RUN · finished " + time(run.finishedAt) : "LIVE RUN · in progress";
    $("run-title").textContent = SCENARIO_NAMES[run.scenario] || run.scenario;
    var asked = run.askedApi ? " The worker asks for GET https://" + run.askedApi.host + run.askedApi.path + (run.askedApiIsExample ? " (the service's built-in example of an API the mandate does not name; you can name your own)." : ".") : "";
    $("run-meta").textContent = "Mandate names GET https://" + run.api.host + run.api.path + "." + asked + " Started " + time(run.createdAt) + ". Run id " + run.id + ".";
    var wait = $("run-wait");
    if (run.state === "queued" && view.queue) { wait.hidden = false; wait.textContent = "Waiting in the queue: position " + view.queue.position + ", about " + view.queue.etaSeconds + " s." + (view.queue.typicalPaidRunSeconds ? " A paid run takes about " + view.queue.typicalPaidRunSeconds + " s on this host (measured)." : " A paid run takes 20–90 s depending on the host."); }
    else if (run.state === "waiting" && run.wait) { wait.hidden = false; wait.textContent = "Waiting for the Router's own limits until about " + time(run.wait.untilAt) + ": " + run.wait.reason + "."; }
    else { wait.hidden = true; }
    var steps = $("steps");
    steps.textContent = "";
    run.steps.forEach(function (step) {
      var item = el("li");
      item.appendChild(el("span", "badge " + step.state, step.state.toUpperCase()));
      var body = el("span", null, step.title);
      if (step.note) body.appendChild(el("span", "note", step.note));
      item.appendChild(body);
      steps.appendChild(item);
    });
    renderResult(run);
    var links = $("run-links");
    links.textContent = "";
    links.appendChild(document.createTextNode("Permanent link: "));
    links.appendChild(link("/runs/" + run.id, location.origin + "/runs/" + run.id));
    links.appendChild(document.createTextNode(" · as JSON: "));
    links.appendChild(link("/api/runs/" + run.id, "/api/runs/" + run.id));
    if (run.state === "done") { stop(); $("go").disabled = false; loadRecent(); loadStatus(); }
  }

  function follow(id) {
    stop();
    var read = function () { getJson("/api/runs/" + id).then(function (answer) { if (answer.status === 200) renderRun(answer.body); }).catch(function () {}); };
    read();
    if (window.EventSource) {
      source = new EventSource("/api/runs/" + id + "/events");
      source.addEventListener("run", function (event) { try { renderRun(JSON.parse(event.data)); } catch (e) {} });
      source.onerror = function () { if (source) { source.close(); source = null; } if (!poll) poll = setInterval(read, 2000); };
    } else {
      poll = setInterval(read, 2000);
    }
  }

  function loadRecent() {
    getJson("/api/runs").then(function (answer) {
      var list = $("recent");
      list.textContent = "";
      var runs = (answer.body.runs || []).slice(0, 10);
      if (runs.length === 0) { list.appendChild(el("li", null, "None yet.")); return; }
      runs.forEach(function (run) {
        var item = el("li");
        item.appendChild(link("/runs/" + run.id, SCENARIO_NAMES[run.scenario] || run.scenario));
        item.appendChild(el("span", null, run.outcome ? run.outcome.replace(/_/g, " ") : run.state));
        item.appendChild(el("span", "when", time(run.createdAt)));
        list.appendChild(item);
      });
    }).catch(function () {});
  }
  function renderLimits(limits) {
    if (!limits || !limits.paid || !limits.free) return;
    $("limits").textContent = "Limits per address: " + limits.paid.perIpPerHour + " paid runs an hour and " + limits.paid.perIpPerDay + " a day; the free “refused” runs are counted separately, " + limits.free.perIpPerHour + " an hour and " + limits.free.perIpPerDay + " a day. A refusal for this reason answers 429 with retryAfterSeconds.";
  }
  function loadStatus() { getJson("/api/status").then(function (answer) { renderStatus(answer.body); renderLimits(answer.body.rateLimits); }).catch(function () { $("status").textContent = "The service did not answer."; $("status").className = "status no"; }); }

  var scenarioOf = function () { var checked = document.querySelector('input[name="scenario"]:checked'); return checked ? checked.value : "verified"; };
  Array.prototype.forEach.call(document.querySelectorAll('input[name="scenario"]'), function (input) {
    input.addEventListener("change", function () { $("ask").hidden = scenarioOf() !== "refused"; });
  });

  $("form").addEventListener("submit", function (event) {
    event.preventDefault();
    var error = $("form-error");
    error.hidden = true;
    var api = document.querySelector('input[name="api"]:checked');
    var body = { scenario: scenarioOf(), api: api ? api.value : undefined };
    if (body.scenario === "refused") {
      var host = $("ask-host").value.trim();
      var path = $("ask-path").value.trim();
      if (host || path) { body.askHost = host; body.askPath = path || "/"; }
    }
    $("go").disabled = true;
    fetch("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(function (response) { return response.json().then(function (answer) { return { status: response.status, body: answer }; }); })
      .then(function (answer) {
        if (answer.status !== 202) { error.textContent = (answer.body.detail || "The run was not accepted.") + (answer.body.retryAfterSeconds ? " Try again in about " + Math.ceil(answer.body.retryAfterSeconds / 60) + " min." : "") + (answer.body.error ? " (" + answer.body.error + ")" : ""); error.hidden = false; $("go").disabled = false; return; }
        history.pushState(null, "", "/runs/" + answer.body.id);
        renderRun(answer.body);
        follow(answer.body.id);
        $("run").scrollIntoView({ behavior: "smooth", block: "start" });
      })
      .catch(function () { error.textContent = "The service did not answer."; error.hidden = false; $("go").disabled = false; });
  });

  getJson("/api").then(function (answer) { $("means").textContent = answer.body.whatVerifiedMeans || ""; $("trusted").textContent = answer.body.whoIsTrusted || ""; }).catch(function () {});
  loadStatus();
  loadRecent();
  var shown = /^\/runs\/([0-9a-f]{12})$/.exec(location.pathname);
  if (shown) follow(shown[1]);
})();
