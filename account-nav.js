(() => {
  "use strict";

  const nav = document.getElementById("accountNav");
  if (!nav) return;

  const client = window.BetterAuthClient
    ? window.BetterAuthClient.createAuthClient({ baseURL: "" })
    : null;

  function link(href, text, className = "account-link") {
    const a = document.createElement("a");
    a.className = className;
    a.href = href;
    a.textContent = text;
    return a;
  }

  function renderSignedOut() {
    nav.innerHTML = "";
    nav.append(link("/docs", "Docs"), link("/signup", "Sign in"));
  }

  function renderSignedIn(user) {
    nav.innerHTML = "";

    const who = document.createElement("span");
    who.className = "account-user";
    const name = document.createElement("span");
    name.className = "account-name";
    name.textContent = user.name || "Signed in";
    const email = document.createElement("span");
    email.className = "account-email";
    email.textContent = user.email || "";
    who.append(name, email);

    const out = document.createElement("button");
    out.type = "button";
    out.className = "account-out";
    out.textContent = "Sign out";
    out.addEventListener("click", async () => {
      out.disabled = true;
      try {
        await client.signOut();
      } catch {}
      renderSignedOut();
      window.dispatchEvent(new Event("phonon-auth-changed"));
    });

    nav.append(link("/docs", "Docs"), link("/#history", "History"), link("/account", "Account"), who, out);
  }

  if (!client) {
    renderSignedOut();
    return;
  }

  client
    .getSession()
    .then(({ data }) => {
      if (data && data.user) renderSignedIn(data.user);
      else renderSignedOut();
    })
    .catch(() => renderSignedOut());
})();
