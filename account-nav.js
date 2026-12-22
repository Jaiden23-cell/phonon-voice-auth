(() => {
  "use strict";

  const nav = document.getElementById("accountNav");
  if (!nav) return;

  const client = window.BetterAuthClient
    ? window.BetterAuthClient.createAuthClient({ baseURL: "" })
    : null;

  function renderSignedOut() {
    nav.innerHTML = "";
    const link = document.createElement("a");
    link.className = "account-link";
    link.href = "/signup";
    link.textContent = "Sign in";
    nav.appendChild(link);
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
    });

    nav.append(who, out);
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
