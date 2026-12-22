(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const signedOutPanel = $("signedOutPanel");
  const accountPanel = $("accountPanel");
  const accountName = $("accountName");
  const accountEmail = $("accountEmail");
  const signOutBtn = $("signOutBtn");

  const createForm = $("createKeyForm");
  const keyNameInput = $("keyName");
  const createKeyBtn = $("createKeyBtn");
  const createKeyLabel = $("createKeyLabel");
  const keyError = $("keyError");

  const newKeyPanel = $("newKeyPanel");
  const newKeyName = $("newKeyName");
  const newKeyValue = $("newKeyValue");
  const copyNewKey = $("copyNewKey");

  const keyList = $("keyList");
  const keysEmpty = $("keysEmpty");
  const baseUrlText = $("baseUrlText");

  const client = window.BetterAuthClient
    ? window.BetterAuthClient.createAuthClient({ baseURL: "" })
    : null;

  let keys = [];
  let revealedKeyId = null;
  let busy = false;

  // The production base URL is https://phonon-voice.vercel.app/v1. Use the
  // current origin so previews and local runs show the right URL too.
  const baseUrl = `${window.location.origin}/v1`;
  if (baseUrlText) baseUrlText.textContent = baseUrl;
  const snippetCode = $("snippetCode");
  if (snippetCode) {
    snippetCode.textContent = snippetCode.textContent.replace(
      /base_url="[^"]*"/,
      `base_url="${baseUrl}"`,
    );
  }

  const dateFmt = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const numberFmt = new Intl.NumberFormat();

  function formatDate(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return "Never";
    try {
      return dateFmt.format(new Date(Number(ms)));
    } catch {
      return "—";
    }
  }

  function showError(message) {
    keyError.textContent = message;
    keyError.hidden = false;
  }
  function clearError() {
    keyError.textContent = "";
    keyError.hidden = true;
  }

  function setBusy(flag) {
    busy = flag;
    createKeyBtn.disabled = flag;
    createKeyBtn.querySelector(".spinner").hidden = !flag;
    createKeyLabel.textContent = flag ? "Creating…" : "Create key";
  }

  async function api(path, options = {}) {
    const init = {
      method: options.method || "GET",
      credentials: "same-origin",
      headers: { accept: "application/json", ...(options.headers || {}) },
    };
    if (options.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, init);
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (res.status === 401) return { unauthorized: true, status: res.status, data };
    if (!res.ok) {
      const message =
        (data && data.error && data.error.message) ||
        (data && data.message) ||
        `Request failed (${res.status}).`;
      return { error: message, status: res.status, data };
    }
    return { data, status: res.status };
  }

  // ---------- rendering ----------

  function renderKeys() {
    keyList.textContent = "";
    keysEmpty.hidden = keys.length > 0;

    for (const key of keys) {
      const li = document.createElement("li");
      li.className = "key-item";

      const idBox = document.createElement("div");
      idBox.className = "key-id";
      const name = document.createElement("span");
      name.className = "key-name";
      name.textContent = key.name;
      const mask = document.createElement("code");
      mask.className = "key-mask";
      mask.textContent = `${key.prefix}…${key.last4}`;
      idBox.append(name, mask);

      const stats = document.createElement("dl");
      stats.className = "key-stats";
      const rows = [
        ["Created", formatDate(key.createdAt)],
        ["Last used", key.lastUsedAt ? formatDate(key.lastUsedAt) : "Never"],
        ["Requests", numberFmt.format(key.requestCount || 0)],
        ["Characters", numberFmt.format(key.characterCount || 0)],
      ];
      for (const [label, value] of rows) {
        const wrap = document.createElement("div");
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.textContent = value;
        if (label === "Last used" || label === "Created") dd.title = value;
        wrap.append(dt, dd);
        stats.appendChild(wrap);
      }

      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "btn-revoke";
      revoke.textContent = "Revoke";
      revoke.setAttribute("aria-label", `Revoke key ${key.name}`);
      revoke.addEventListener("click", () => handleRevoke(key, revoke));

      li.append(idBox, stats, revoke);
      keyList.appendChild(li);
    }
  }

  function showRevealedKey(data) {
    revealedKeyId = data.apiKey.id;
    newKeyName.textContent = data.apiKey.name;
    newKeyValue.textContent = data.key;
    newKeyPanel.hidden = false;
    copyNewKey.textContent = "Copy key";
    copyNewKey.classList.remove("copied");
    newKeyPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function hideRevealedKey() {
    revealedKeyId = null;
    newKeyValue.textContent = "";
    newKeyPanel.hidden = true;
  }

  function showSignedIn(user) {
    signedOutPanel.hidden = true;
    accountPanel.hidden = false;
    accountName.textContent = user.name || "Your account";
    accountEmail.textContent = user.email || "";
  }

  function showSignedOut() {
    accountPanel.hidden = true;
    signedOutPanel.hidden = false;
    keys = [];
    hideRevealedKey();
  }

  // ---------- copy ----------

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }

  function flashCopied(button, ok) {
    const original = button.dataset.label || button.textContent;
    button.dataset.label = original;
    button.textContent = ok ? "Copied" : "Copy failed";
    button.classList.toggle("copied", ok);
    setTimeout(() => {
      button.textContent = original;
      button.classList.remove("copied");
    }, 1600);
  }

  async function handleCopyNewKey() {
    const text = newKeyValue.textContent || "";
    if (!text) return;
    const ok = await copyText(text);
    flashCopied(copyNewKey, ok);
  }

  // ---------- actions ----------

  async function loadKeys() {
    const result = await api("/api/keys");
    if (result.unauthorized) {
      showSignedOut();
      return;
    }
    if (result.error) {
      showError(result.error);
      return;
    }
    keys = (result.data && result.data.keys) || [];
    renderKeys();
  }

  async function handleCreate(event) {
    event.preventDefault();
    if (busy) return;
    clearError();

    const name = keyNameInput.value.trim();
    if (!name) {
      keyNameInput.classList.add("invalid");
      showError("Enter a name for the key.");
      keyNameInput.focus();
      return;
    }
    if (name.length > 80) {
      keyNameInput.classList.add("invalid");
      showError("Key names can be at most 80 characters.");
      keyNameInput.focus();
      return;
    }

    setBusy(true);
    const result = await api("/api/keys", { method: "POST", body: { name } });
    setBusy(false);

    if (result.unauthorized) {
      showSignedOut();
      return;
    }
    if (result.error) {
      showError(result.error);
      return;
    }

    const created = result.data;
    keys = [created.apiKey, ...keys];
    renderKeys();
    showRevealedKey(created);
    createForm.reset();
    keyNameInput.classList.remove("invalid");
  }

  async function handleRevoke(key, button) {
    if (button.disabled) return;
    const ok = window.confirm(
      `Revoke "${key.name}"? Any app using this key will stop working immediately.`,
    );
    if (!ok) return;
    clearError();
    button.disabled = true;
    button.textContent = "Revoking…";
    const result = await api(`/api/keys/${encodeURIComponent(key.id)}`, { method: "DELETE" });
    if (result.unauthorized) {
      showSignedOut();
      return;
    }
    if (result.error) {
      button.disabled = false;
      button.textContent = "Revoke";
      showError(result.error);
      return;
    }
    keys = keys.filter((k) => k.id !== key.id);
    if (revealedKeyId === key.id) hideRevealedKey();
    renderKeys();
  }

  async function handleSignOut() {
    if (!client) {
      showSignedOut();
      return;
    }
    signOutBtn.disabled = true;
    try {
      await client.signOut();
    } catch {}
    signOutBtn.disabled = false;
    showSignedOut();
  }

  function wire() {
    createForm.addEventListener("submit", handleCreate);
    keyNameInput.addEventListener("input", () => {
      keyNameInput.classList.remove("invalid");
      if (!keyError.hidden) clearError();
    });
    copyNewKey.addEventListener("click", handleCopyNewKey);
    signOutBtn.addEventListener("click", handleSignOut);

    for (const button of document.querySelectorAll("[data-copy-target]")) {
      button.addEventListener("click", async () => {
        const target = document.getElementById(button.dataset.copyTarget);
        if (!target) return;
        const ok = await copyText(target.textContent || "");
        flashCopied(button, ok);
      });
    }
  }

  async function boot() {
    wire();
    if (!client) {
      showSignedOut();
      return;
    }
    try {
      const { data } = await client.getSession();
      if (data && data.user) {
        showSignedIn(data.user);
        await loadKeys();
      } else {
        showSignedOut();
      }
    } catch {
      showSignedOut();
    }
  }

  boot();
})();
