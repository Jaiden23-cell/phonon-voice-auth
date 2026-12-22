(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const signedInPanel = $("signedInPanel");
  const authPanel = $("authPanel");
  const signedName = $("signedName");
  const signedEmail = $("signedEmail");
  const signOutBtn = $("signOutBtn");

  const authForm = $("authForm");
  const nameField = $("nameField");
  const nameInput = $("name");
  const emailInput = $("email");
  const passwordInput = $("password");
  const passwordHint = $("passwordHint");
  const githubBtn = $("githubBtn");
  const githubLabel = $("githubLabel");
  const tabSignup = $("tabSignup");
  const tabSignin = $("tabSignin");
  const authTitle = $("authTitle");
  const authSub = $("authSub");
  const submitBtn = $("submitBtn");
  const submitLabel = $("submitLabel");
  const formError = $("formError");
  const turnstileWidget = $("turnstileWidget");
  const turnstileNote = $("turnstileNote");

  let mode = "signup"; // "signup" | "signin"
  let turnstileToken = "";
  let widgetId = null;
  let turnstile = null;
  let busy = false;

  const runtime = window.PHONON_AUTH_CONFIG || {};
  const siteKey =
    String(runtime.turnstileSiteKey || "").trim() ||
    String(document.querySelector('meta[name="turnstile-site-key"]')?.content || "").trim();

  const client = window.BetterAuthClient
    ? window.BetterAuthClient.createAuthClient({ baseURL: "" })
    : null;

  // ---------- errors ----------

  function showError(message) {
    formError.textContent = message;
    formError.hidden = false;
  }
  function clearError() {
    formError.textContent = "";
    formError.hidden = true;
  }

  function mapServerError(error, fallback) {
    if (!error) return fallback;
    const message = String(error.message || error.error?.message || "");
    const code = String(error.code || error.error?.code || "");
    const status = error.status;

    if (status === 429 || code === "TOO_MANY_REQUESTS" || /too many/i.test(message)) {
      return message || "Too many sign-up attempts from this address. Try again in 15 minutes.";
    }
    if (/user already exists|already exists/i.test(message)) {
      return "An account with this email already exists. Switch to Sign in.";
    }
    if (/invalid email or password/i.test(message)) {
      return "That email and password do not match. Check them and try again.";
    }
    if (/missing captcha|captcha verification failed|turnstile/i.test(message)) {
      return "The human check failed or expired. Complete it again and retry.";
    }
    if (/password/i.test(message) && /(short|length|8)/i.test(message)) {
      return "Use at least 8 characters for your password.";
    }
    if (/invalid email/i.test(message)) {
      return "Enter a valid email address.";
    }
    return message || fallback;
  }

  const GITHUB_ERRORS = {
    email_not_found:
      "GitHub sign-in was rejected: your GitHub account has no verified primary email. Verify an email on GitHub, then try again.",
    email_not_verified:
      "GitHub sign-in was rejected: your GitHub email is not verified. Verify your primary email on GitHub, then try again.",
    unable_to_get_user_info:
      "We could not read your GitHub profile. Try again in a moment.",
    invalid_code: "The GitHub sign-in expired. Try again.",
    oauth_provider_not_found: "GitHub sign-in is not configured on this site yet.",
    oauth_link_error: "GitHub sign-in failed. Try again.",
    no_code: "GitHub sign-in was cancelled. Try again.",
    state_mismatch: "GitHub sign-in expired. Try again.",
  };

  function showCallbackErrorFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("error");
    if (!code) return;
    const friendly =
      GITHUB_ERRORS[code] ||
      (code === "email_not_found" || code === "email_not_verified"
        ? GITHUB_ERRORS.email_not_found
        : "Sign-in did not finish. Try again.");
    showError(friendly);
    params.delete("error");
    params.delete("error_description");
    const qs = params.toString();
    const clean = window.location.pathname + (qs ? `?${qs}` : "") + window.location.hash;
    window.history.replaceState(null, "", clean);
  }

  // ---------- turnstile ----------

  function setTurnstileNote(text) {
    if (!text) {
      turnstileNote.hidden = true;
      turnstileNote.textContent = "";
      return;
    }
    turnstileNote.hidden = false;
    turnstileNote.textContent = text;
  }

  function loadTurnstileScript() {
    return new Promise((resolve, reject) => {
      if (window.turnstile) return resolve(window.turnstile);
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = () => resolve(window.turnstile);
      script.onerror = () => reject(new Error("load failed"));
      document.head.appendChild(script);
    });
  }

  async function setupTurnstile() {
    if (!siteKey) {
      setTurnstileNote("The human check is not configured. Set TURNSTILE_SITE_KEY to turn on sign-up.");
      return;
    }
    try {
      turnstile = await loadTurnstileScript();
    } catch {
      setTurnstileNote("Could not load the human check. Check your connection and reload the page.");
      return;
    }
    if (!turnstile || !turnstile.render) {
      setTurnstileNote("Could not load the human check. Reload the page.");
      return;
    }
    widgetId = turnstile.render(turnstileWidget, {
      sitekey: siteKey,
      theme: "light",
      action: "signup",
      callback: (token) => {
        turnstileToken = token || "";
        setTurnstileNote("");
      },
      "expired-callback": () => {
        turnstileToken = "";
      },
      "error-callback": () => {
        turnstileToken = "";
        showError("The human check hit an error. Complete it again.");
      },
    });
  }

  function resetTurnstile() {
    turnstileToken = "";
    if (turnstile && widgetId !== null) {
      try {
        turnstile.reset(widgetId);
      } catch {}
    }
  }

  // ---------- view state ----------

  function setMode(next) {
    if (busy) return;
    mode = next;
    const signup = mode === "signup";
    tabSignup.classList.toggle("on", signup);
    tabSignin.classList.toggle("on", !signup);
    tabSignup.setAttribute("aria-selected", signup ? "true" : "false");
    tabSignin.setAttribute("aria-selected", !signup ? "true" : "false");
    nameField.hidden = !signup;
    nameInput.required = signup;
    passwordInput.autocomplete = signup ? "new-password" : "current-password";
    passwordHint.hidden = !signup;
    authTitle.textContent = signup ? "Create your account" : "Welcome back";
    authSub.textContent = signup
      ? "Start with GitHub, or use an email and password."
      : "Sign in with GitHub, or use your email and password.";
    submitLabel.textContent = signup ? "Create account" : "Sign in";
    githubLabel.textContent = signup ? "Continue with GitHub" : "Sign in with GitHub";
    clearError();
    resetTurnstile();
  }

  function setBusy(flag, label) {
    busy = flag;
    submitBtn.disabled = flag;
    githubBtn.disabled = flag;
    submitBtn.classList.toggle("loading", flag);
    submitBtn.querySelector(".spinner").hidden = !flag;
    if (label) submitLabel.textContent = label;
    if (!flag) submitLabel.textContent = mode === "signup" ? "Create account" : "Sign in";
  }

  function showSignedIn(user) {
    authPanel.hidden = true;
    signedInPanel.hidden = false;
    signedName.textContent = user.name || "Signed in";
    signedEmail.textContent = user.email || "";
  }

  function showSignedOut() {
    signedInPanel.hidden = true;
    authPanel.hidden = false;
  }

  // ---------- actions ----------

  function requireClient() {
    if (!client) {
      showError("The sign-in script did not load. Reload the page and try again.");
      return false;
    }
    return true;
  }

  function validateForm() {
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    const name = nameInput.value.trim();
    emailInput.classList.remove("invalid");
    passwordInput.classList.remove("invalid");
    nameInput.classList.remove("invalid");

    if (mode === "signup" && !name) {
      nameInput.classList.add("invalid");
      showError("Enter your name.");
      nameInput.focus();
      return null;
    }
    if (!email || !emailInput.checkValidity() || !email.includes("@")) {
      emailInput.classList.add("invalid");
      showError("Enter a valid email address.");
      emailInput.focus();
      return null;
    }
    if (!password) {
      passwordInput.classList.add("invalid");
      showError("Enter your password.");
      passwordInput.focus();
      return null;
    }
    if (mode === "signup" && password.length < 8) {
      passwordInput.classList.add("invalid");
      showError("Use at least 8 characters for your password.");
      passwordInput.focus();
      return null;
    }
    return { name, email, password };
  }

  function captchaHeaders() {
    return { headers: { "x-captcha-response": turnstileToken } };
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy || !requireClient()) return;
    clearError();

    const values = validateForm();
    if (!values) return;

    if (!turnstileToken) {
      showError(
        siteKey
          ? "Complete the human check above first."
          : "Sign-up is not configured yet. Set TURNSTILE_SITE_KEY and reload.",
      );
      return;
    }

    const label = mode === "signup" ? "Creating account…" : "Signing in…";
    setBusy(true, label);

    let result;
    try {
      if (mode === "signup") {
        result = await client.signUp.email({
          name: values.name,
          email: values.email,
          password: values.password,
          fetchOptions: captchaHeaders(),
        });
      } else {
        result = await client.signIn.email({
          email: values.email,
          password: values.password,
          fetchOptions: captchaHeaders(),
        });
      }
    } catch (error) {
      result = { error: { message: error && error.message } };
    }

    if (result && result.error) {
      setBusy(false);
      showError(
        mapServerError(
          result.error,
          mode === "signup"
            ? "Could not create the account. Try again."
            : "Could not sign you in. Try again.",
        ),
      );
      resetTurnstile();
      return;
    }

    // Success: small delay so the state reads clearly, then go to the voice.
    setBusy(true, mode === "signup" ? "Account ready. Opening…" : "Signed in. Opening…");
    window.location.assign("/");
  }

  async function handleGithub() {
    if (busy || !requireClient()) return;
    clearError();
    if (!turnstileToken) {
      showError(
        siteKey
          ? "Complete the human check above first."
          : "Sign-up is not configured yet. Set TURNSTILE_SITE_KEY and reload.",
      );
      return;
    }
    setBusy(true, "Opening GitHub…");
    githubLabel.textContent = "Opening GitHub…";

    let result;
    try {
      result = await client.signIn.social({
        provider: "github",
        callbackURL: "/",
        errorCallbackURL: "/signup",
        fetchOptions: captchaHeaders(),
      });
    } catch (error) {
      result = { error: { message: error && error.message } };
    }

    if (result && result.error) {
      setBusy(false);
      githubLabel.textContent = mode === "signup" ? "Continue with GitHub" : "Sign in with GitHub";
      showError(
        mapServerError(result.error, "Could not start GitHub sign-in. Try again."),
      );
      resetTurnstile();
      return;
    }

    if (result && result.data && result.data.url) {
      window.location.assign(result.data.url);
      return;
    }
    // The client may already be navigating.
  }

  async function handleSignOut() {
    if (!requireClient()) return;
    signOutBtn.disabled = true;
    try {
      await client.signOut();
    } catch {}
    signOutBtn.disabled = false;
    showSignedOut();
    setMode("signup");
    resetTurnstile();
  }

  function wire() {
    tabSignup.addEventListener("click", () => setMode("signup"));
    tabSignin.addEventListener("click", () => setMode("signin"));
    authForm.addEventListener("submit", handleSubmit);
    githubBtn.addEventListener("click", handleGithub);
    signOutBtn.addEventListener("click", handleSignOut);

    for (const el of [nameInput, emailInput, passwordInput]) {
      el.addEventListener("input", () => {
        el.classList.remove("invalid");
        if (!formError.hidden) clearError();
      });
    }
  }

  async function boot() {
    wire();
    setMode("signup");
    setupTurnstile();

    if (client) {
      try {
        const { data } = await client.getSession();
        if (data && data.user) {
          showSignedIn(data.user);
        } else {
          showCallbackErrorFromUrl();
        }
      } catch {
        showCallbackErrorFromUrl();
      }
    } else {
      showError("The sign-in script did not load. Reload the page and try again.");
    }
  }

  boot();
})();
