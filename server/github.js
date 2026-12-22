// GitHub OAuth profile lookup with a strict verified primary email check.
//
// GitHub users can hide their email from GET /user. With the user:email scope
// we read GET /user/emails instead. An account is accepted only when it has a
// primary email that GitHub marks as verified. No account-age check is done.

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "phonon-voice-auth";

function githubHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
  };
}

// Picks the verified primary email from the GitHub /user/emails payload.
// Returns null when there is no verified primary email.
export function pickVerifiedPrimaryEmail(emails) {
  if (!Array.isArray(emails)) return null;
  const hit = emails.find(
    (entry) =>
      entry &&
      entry.primary === true &&
      entry.verified === true &&
      typeof entry.email === "string" &&
      entry.email.includes("@"),
  );
  return hit ? hit.email.trim().toLowerCase() : null;
}

// Builds the Better Auth user info object from GitHub data.
// When no verified primary email exists, `email` is left empty and
// `emailVerified` is false. Better Auth then rejects the callback with
// `error=email_not_found` before it creates a user.
export function buildGitHubUserInfo(profile, emails) {
  const email = pickVerifiedPrimaryEmail(emails);
  const user = {
    name: profile?.name || profile?.login || "GitHub user",
    image: profile?.avatar_url || undefined,
    emailVerified: Boolean(email),
  };
  if (typeof profile?.login === "string" && profile.login.trim()) {
    user.githubLogin = profile.login.trim();
  }
  if (email) user.email = email;
  return { user, data: profile || {} };
}

// Fetches /user and /user/emails with the OAuth access token.
// `fetchImpl` can be replaced in tests.
export async function fetchGitHubUserInfo(token, fetchImpl = fetch) {
  const accessToken = token && token.accessToken;
  if (!accessToken) return null;

  let profileRes;
  try {
    profileRes = await fetchImpl(`${GITHUB_API}/user`, {
      headers: githubHeaders(accessToken),
    });
  } catch {
    return null;
  }
  if (!profileRes.ok) return null;

  let profile;
  try {
    profile = await profileRes.json();
  } catch {
    return null;
  }
  if (!profile || typeof profile !== "object") return null;

  let emails = [];
  try {
    const emailsRes = await fetchImpl(`${GITHUB_API}/user/emails`, {
      headers: githubHeaders(accessToken),
    });
    if (emailsRes.ok) emails = await emailsRes.json();
  } catch {
    emails = [];
  }

  return buildGitHubUserInfo(profile, emails);
}
