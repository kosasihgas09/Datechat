const ALLOWED_ORIGINS = [
  "https://kosasihgas09.github.io",
  "http://127.0.0.1:8080",
  "http://localhost:8080",
  "http://127.0.0.1:8092",
  "http://localhost:8092"
];

const IMAGEKIT_UPLOAD_URL =
  "https://upload.imagekit.io/api/v1/files/upload";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

async function verifikasiFirebase(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match || !env.FIREBASE_API_KEY) {
    return null;
  }

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: match[1] })
    }
  );

  if (!response.ok) return null;

  const account = await response.json();
  const user = account.users && account.users[0];

  if (!user || user.disabled || !user.localId) return null;

  return {
    uid: user.localId,
    email: user.email || "",
    idToken: match[1]
  };
}

async function buatAuthUpload(request, env, origin) {
  const user = await verifikasiFirebase(request, env);

  if (!user) {
    return json({ error: "Login Firebase tidak valid atau kedaluwarsa" }, 401, origin);
  }

  if (!env.IMAGEKIT_PRIVATE_KEY) {
    return json({ error: "Konfigurasi ImageKit belum lengkap" }, 500, origin);
  }

  const token = crypto.randomUUID();
  const expire = Math.floor(Date.now() / 1000) + 300;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.IMAGEKIT_PRIVATE_KEY),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(token + expire)
  );

  const signature = Array.from(new Uint8Array(signatureBuffer))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  return json({ token, expire, signature }, 200, origin);
}

async function uploadFotoPrivat(request, env, origin) {
  const user = await verifikasiFirebase(request, env);

  if (!user) {
    return json({ error: "Login Firebase tidak valid atau kedaluwarsa" }, 401, origin);
  }

  if (!env.IMAGEKIT_PRIVATE_KEY) {
    return json({ error: "Konfigurasi ImageKit belum lengkap" }, 500, origin);
  }

  let formMasuk;

  try {
    formMasuk = await request.formData();
  } catch {
    return json({ error: "Data upload tidak valid" }, 400, origin);
  }

  const file = formMasuk.get("file");

  if (!file || typeof file.size !== "number") {
    return json({ error: "File foto tidak ditemukan" }, 400, origin);
  }

  const tipeDiizinkan = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/heic": "heic",
    "image/heif": "heif"
  };

  const ekstensi = tipeDiizinkan[file.type];

  if (!ekstensi) {
    return json({ error: "Format foto tidak didukung" }, 415, origin);
  }

  if (file.size <= 0 || file.size > 25 * 1024 * 1024) {
    return json({ error: "Ukuran foto maksimal 25 MB" }, 413, origin);
  }

  const namaFile =
    "viewonce_" + user.uid + "_" + crypto.randomUUID() + "." + ekstensi;

  const formKeluar = new FormData();
  formKeluar.append("file", file, namaFile);
  formKeluar.append("fileName", namaFile);
  formKeluar.append("folder", "/Home/DateChat/chat-media");
  formKeluar.append("useUniqueFileName", "true");
  formKeluar.append("isPrivateFile", "true");

  try {
    const basicAuth = btoa(env.IMAGEKIT_PRIVATE_KEY + ":");

    const uploadResponse = await fetch(IMAGEKIT_UPLOAD_URL, {
      method: "POST",
      headers: {
        "Authorization": "Basic " + basicAuth
      },
      body: formKeluar
    });

    const uploadData = await uploadResponse.json();

    if (!uploadResponse.ok || !uploadData.fileId || !uploadData.url) {
      return json({
        error: "ImageKit gagal menyimpan foto privat"
      }, 502, origin);
    }

    return json({
      fileId: uploadData.fileId,
      url: uploadData.url,
      filePath: uploadData.filePath || "",
      name: uploadData.name || namaFile,
      size: uploadData.size || file.size,
      fileType: uploadData.fileType || "image"
    }, 200, origin);

  } catch (error) {
    return json({
      error: "Terjadi kesalahan saat upload foto privat"
    }, 500, origin);
  }
}


async function bukaFotoSekali(request, env, origin) {
  const user = await verifikasiFirebase(request, env);

  if (!user) {
    return json({ error: "Login tidak valid atau kedaluwarsa." }, 401, origin);
  }

  if (!env.VIEW_ONCE || !env.IMAGEKIT_PRIVATE_KEY) {
    return json({ error: "Konfigurasi Lihat Sekali belum lengkap." }, 500, origin);
  }

  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: "Permintaan tidak valid." }, 400, origin);
  }

  const roomId = input.roomId;
  const messageId = input.messageId;

  if (
    typeof roomId !== "string" || !roomId ||
    typeof messageId !== "string" || !messageId ||
    roomId.length > 256 || messageId.length > 256
  ) {
    return json({ error: "ID ruang atau pesan tidak valid." }, 400, origin);
  }

  const firestoreBase =
    "https://firestore.googleapis.com/v1/projects/datechat-2df69/databases/(default)/documents";

  const firestoreHeaders = {
    "Authorization": "Bearer " + user.idToken
  };

  let tahapViewOnce = "FIRESTORE_ROOM";

  try {
    // Pastikan akun merupakan anggota ruang chat.
    const roomResponse = await fetch(
      firestoreBase + "/rooms/" + encodeURIComponent(roomId),
      { headers: firestoreHeaders }
    );

    if (!roomResponse.ok) {
      const roomErrorBody = await roomResponse.text();
      console.error("VIEW_ONCE_FIRESTORE_ROOM_FAILED", {
        status: roomResponse.status,
        statusText: roomResponse.statusText,
        response: roomErrorBody.slice(0, 1000)
      });
      return json({ error: "Ruang chat tidak ditemukan atau tidak dapat diakses." }, 403, origin);
    }

    const roomData = await roomResponse.json();
    const anggota = roomData.fields?.members?.arrayValue?.values || [];
    const anggotaUid = anggota.map(item => item.stringValue);

    if (!anggotaUid.includes(user.uid)) {
      return json({ error: "Kamu bukan anggota ruang chat ini." }, 403, origin);
    }

    // Ambil dokumen pesan menggunakan token pengguna.
    tahapViewOnce = "FIRESTORE_MESSAGE";
    const messageResponse = await fetch(
      firestoreBase + "/rooms/" + encodeURIComponent(roomId) +
      "/messages/" + encodeURIComponent(messageId),
      { headers: firestoreHeaders }
    );

    if (!messageResponse.ok) {
      return json({ error: "Pesan tidak ditemukan atau tidak dapat diakses." }, 404, origin);
    }

    const messageData = await messageResponse.json();
    const fields = messageData.fields || {};

    const senderId = fields.senderId?.stringValue;
    const isViewOnce = fields.viewOnce?.booleanValue === true;
    const mediaType = fields.mediaType?.stringValue;
    const mediaUrl = fields.mediaUrl?.stringValue;

    if (senderId === user.uid) {
      return json({ error: "Pengirim tidak dapat membuka foto Lihat Sekali." }, 403, origin);
    }

    if (!isViewOnce || mediaType !== "image" || !mediaUrl) {
      return json({ error: "Pesan bukan foto Lihat Sekali yang valid." }, 400, origin);
    }

    // Batasi akses hanya pada folder privat DateChat.
    const privateUrl = new URL(mediaUrl);
    const prefix = "/mnibhtavn/Home/DateChat/chat-media/";

    if (
      privateUrl.protocol !== "https:" ||
      privateUrl.hostname !== "ik.imagekit.io" ||
      !privateUrl.pathname.startsWith(prefix) ||
      privateUrl.search ||
      privateUrl.hash ||
      privateUrl.username ||
      privateUrl.password
    ) {
      return json({ error: "Lokasi foto privat tidak valid." }, 400, origin);
    }

    // Tanda tangani URL hanya di server. Jangan kirim URL ini ke browser.
    const endpointPrefix = "/mnibhtavn/";
    const relativePath = privateUrl.pathname.slice(endpointPrefix.length);
    const expire = Math.floor(Date.now() / 1000) + 60;

    tahapViewOnce = "IMAGEKIT_SIGNING";
    const signingKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.IMAGEKIT_PRIVATE_KEY),
      { name: "HMAC", hash: "SHA-1" },
      false,
      ["sign"]
    );

    const signatureBuffer = await crypto.subtle.sign(
      "HMAC",
      signingKey,
      new TextEncoder().encode(relativePath + expire)
    );

    const signature = Array.from(new Uint8Array(signatureBuffer))
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");

    privateUrl.searchParams.set("ik-t", String(expire));
    privateUrl.searchParams.set("ik-s", signature);

    tahapViewOnce = "IMAGEKIT_FETCH";
    const imageResponse = await fetch(privateUrl.toString(), {
      redirect: "follow"
    });

    if (!imageResponse.ok) {
      console.error("IMAGEKIT_FETCH_FAILED", {
        status: imageResponse.status,
        statusText: imageResponse.statusText,
        contentType: imageResponse.headers.get("Content-Type") || ""
      });

      return json({
        error: "Foto privat gagal diambil dari penyimpanan.",
        tahap: "IMAGEKIT_FETCH",
        status: imageResponse.status
      }, 502, origin);
    }

    const contentType = imageResponse.headers.get("Content-Type") || "";

    if (!contentType.toLowerCase().startsWith("image/")) {
      return json({ error: "File yang diterima bukan gambar." }, 502, origin);
    }


    // Pastikan seluruh isi gambar diterima sebelum kesempatan dikunci.
    tahapViewOnce = "IMAGE_READ";
    const reader = imageResponse.body?.getReader();
    if (!reader) {
      return json({ error: "Data foto tidak dapat dibaca." }, 502, origin);
    }

    const chunks = [];
    let totalBytes = 0;
    const batasFoto = 25 * 1024 * 1024;

    while (true) {
      const bagian = await reader.read();
      if (bagian.done) break;

      totalBytes += bagian.value.byteLength;
      if (totalBytes > batasFoto) {
        await reader.cancel();
        return json({ error: "Ukuran foto melebihi batas 25 MB." }, 413, origin);
      }

      chunks.push(bagian.value);
    }

    if (totalBytes === 0) {
      return json({ error: "Data foto kosong." }, 502, origin);
    }

    // Potongan gambar dipertahankan untuk dikirim sebagai stream.

    // Kunci kesempatan hanya setelah foto berhasil diambil dan diperiksa.
    // Satu Durable Object untuk setiap kombinasi pesan dan penerima.
    const objectName = roomId + ":" + messageId + ":" + user.uid;
    const objectId = env.VIEW_ONCE.idFromName(objectName);
    const object = env.VIEW_ONCE.get(objectId);

    tahapViewOnce = "DURABLE_OBJECT_CLAIM";
    const claimResponse = await object.fetch(
      "https://view-once.internal/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimId: "opened" })
      }
    );

    if (claimResponse.status === 409) {
      return json({ error: "Foto ini sudah pernah dibuka dan tidak dapat dibuka lagi." }, 409, origin);
    }

    if (!claimResponse.ok) {
      return json({ error: "Gagal mengunci kesempatan membuka foto." }, 500, origin);
    }


    let indeksChunk = 0;
    const responseBody = new ReadableStream({
      pull(controller) {
        if (indeksChunk >= chunks.length) {
          controller.close();
          return;
        }

        controller.enqueue(chunks[indeksChunk]);
        indeksChunk++;
      }
    });

    return new Response(responseBody, {
      status: 200,
      headers: {
        ...corsHeaders(origin),
        "Content-Type": contentType,
        "Cache-Control": "no-store, no-cache, must-revalidate, private",
        "Pragma": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline"
      }
    });

  } catch (error) {
    const namaError = error?.name || "Error";
    console.error("VIEW_ONCE_OPEN_ERROR", {
      tahap: tahapViewOnce,
      namaError
    });
    return json({
      error: "Terjadi kesalahan saat membuka foto.",
      tahap: tahapViewOnce,
      namaError
    }, 500, origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (!ALLOWED_ORIGINS.includes(origin)) {
      return new Response("Origin tidak diizinkan", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin)
      });
    }

    if (request.method !== "POST") {
      return json({ error: "Method tidak diizinkan" }, 405, origin);
    }

    const url = new URL(request.url);

    if (url.pathname === "/auth") {
      try {
        return await buatAuthUpload(request, env, origin);
      } catch (error) {
        return json({ error: "Terjadi kesalahan pada server" }, 500, origin);
      }
    }

    if (url.pathname === "/view-once/upload") {
      return uploadFotoPrivat(request, env, origin);
    }

    if (url.pathname === "/view-once/open") {
      return bukaFotoSekali(request, env, origin);
    }

    return json({ error: "Endpoint tidak ditemukan" }, 404, origin);
  }
};

export class ViewOnceStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;

    this.ready = state.blockConcurrencyWhile(async () => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS opened (
          id TEXT PRIMARY KEY,
          opened_at INTEGER NOT NULL
        )
      `);
    });
  }

  async fetch(request) {
    await this.ready;

    if (request.method !== "POST") {
      return new Response("Method tidak diizinkan", { status: 405 });
    }

    let input;
    try {
      input = await request.json();
    } catch {
      return new Response("Permintaan tidak valid", { status: 400 });
    }

    if (input.claimId !== "opened") {
      return new Response("Kunci tidak valid", { status: 400 });
    }

    const inserted = this.state.storage.sql.exec(
      "INSERT OR IGNORE INTO opened (id, opened_at) VALUES (?, ?) RETURNING id",
      "opened",
      Date.now()
    ).toArray();

    if (!inserted.length) {
      return new Response("Foto sudah pernah dibuka", { status: 409 });
    }

    return new Response("Kesempatan membuka foto berhasil digunakan", {
      status: 200
    });
  }
}
