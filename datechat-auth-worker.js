
const ALLOWED_ORIGINS = [
  "https://kosasihgas09.github.io",
  "http://127.0.0.1:8080",
  "http://localhost:8080",
  "http://127.0.0.1:8081"
];

function responseJSON(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    }
  });
}

async function firebaseLookup(idToken, apiKey) {
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.users?.[0]) {
    const detail = data.error?.message || ("HTTP_" + response.status);
    throw new Error("Verifikasi token Firebase gagal: " + detail);
  }

  return data.users[0];
}

async function getFirestoreDocument(projectId, collection, id, idToken) {
  const url =
    `https://firestore.googleapis.com/v1/projects/${projectId}` +
    `/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${idToken}`
    }
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const detail = errorData.error?.message || ("HTTP_" + response.status);
    throw new Error(
      "Firestore gagal membaca " + collection + " (HTTP " +
      response.status + "): " + detail
    );
  }

  return response.json();
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (!ALLOWED_ORIGINS.includes(origin)) {
      return new Response("Origin tidak diizinkan.", {
        status: 403
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin"
        }
      });
    }

    if (request.method !== "POST") {
      return responseJSON({ error: "Metode tidak diizinkan." }, 405, origin);
    }

    const path = new URL(request.url).pathname;

    try {
      const body = await request.json();

      if (path === "/sync") {
        if (!body.idToken) {
          return responseJSON({ error: "Token tidak ditemukan." }, 400, origin);
        }

        const account = await firebaseLookup(body.idToken, env.FIREBASE_API_KEY);
        const uid = account.localId;
        const email = account.email;

        const profile = await getFirestoreDocument(
          "datechat-2df69", "publicProfiles", uid, body.idToken
        );

        const username = profile.fields?.username?.stringValue || "";
        const profileUid = profile.fields?.uid?.stringValue || "";

        if (profileUid !== uid || !/^[a-z0-9_]{4,20}$/.test(username)) {
          return responseJSON({ error: "Profil atau username tidak valid." }, 400, origin);
        }

        const usernameDoc = await getFirestoreDocument(
          "datechat-2df69", "usernames", username, body.idToken
        );

        const claimedUid = usernameDoc.fields?.uid?.stringValue || "";
        const claimedUsername = usernameDoc.fields?.username?.stringValue || "";

        if (claimedUid !== uid || claimedUsername !== username) {
          return responseJSON({ error: "Klaim username tidak cocok." }, 403, origin);
        }

        const dataKV = JSON.stringify({ uid, email });

        await env.DATECHAT_USERS.put(username, dataKV);

        const hasilKV = await env.DATECHAT_USERS.get(username);

        if (hasilKV !== dataKV) {
          throw new Error("Verifikasi penyimpanan username di KV gagal.");
        }

        return responseJSON({
          ok: true,
          username,
          kvVerified: true
        }, 200, origin);
      }

      if (path === "/login") {
        const username = String(body.username || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (!/^[a-z0-9_]{4,20}$/.test(username) || !password) {
          return responseJSON({ error: "Username atau password salah." }, 400, origin);
        }

        const saved = await env.DATECHAT_USERS.get(username);

        if (!saved) {
          return responseJSON({ error: "Username atau password salah." }, 401, origin);
        }

        const mapping = JSON.parse(saved);

        const loginResponse = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: mapping.email,
              password,
              returnSecureToken: true
            })
          }
        );

        const loginData = await loginResponse.json();

        if (!loginResponse.ok || loginData.localId !== mapping.uid) {
          return responseJSON({ error: "Username atau password salah." }, 401, origin);
        }

        return responseJSON({ ok: true, email: loginData.email }, 200, origin);
      }

      return responseJSON({ error: "Endpoint tidak ditemukan." }, 404, origin);

    } catch (error) {
      console.error("DateChat Auth:", error.message);
      return responseJSON({
        error: error.message || "Terjadi kesalahan pada layanan login."
      }, 500, origin);
    }
  }
};
