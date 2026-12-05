const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization"
};

const j = (v, s = 200) => new Response(JSON.stringify(v), {
  status: s,
  headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
});
const enc = s => new TextEncoder().encode(s);
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/,"");

async function sign(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return b64(await crypto.subtle.sign("HMAC", key, enc(payload)));
}

async function cloudinarySignature(params, secret) {
  const toSign = Object.keys(params).sort()
    .map(k => `${k}=${params[k]}`).join("&") + secret;
  const digest = await crypto.subtle.digest("SHA-1", enc(toSign));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function cloudinaryRequest(env, endpoint, params) {
  const cloud = env.CLOUDINARY_CLOUD_NAME;
  const apiKey = env.CLOUDINARY_API_KEY;
  const apiSecret = env.CLOUDINARY_API_SECRET;
  if (!cloud || !apiKey || !apiSecret) {
    throw new Error("Cloudinary credentials are not configured");
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const signedParams = { ...params, timestamp };
  const signature = await cloudinarySignature(signedParams, apiSecret);
  const form = new FormData();
  for (const [key, value] of Object.entries(signedParams)) form.append(key, String(value));
  form.append("api_key", apiKey);
  form.append("signature", signature);

  const response = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${endpoint}`, {
    method: "POST",
    body: form
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Cloudinary request failed");
  return data;
}

async function deleteCloudinaryImage(env, publicId) {
  if (!publicId) return;
  await cloudinaryRequest(env, "image/destroy", { public_id: publicId });
}

async function session(request, env) {
  const c = request.headers.get("Cookie") || "";
  const m = c.match(/nf_session=([^;]+)/);
  if (!m || !env.SESSION_SECRET) return false;
  const [p, s] = m[1].split(".");
  if (!p || !s || await sign(p, env.SESSION_SECRET) !== s) return false;
  try { return JSON.parse(atob(p)).exp > Date.now(); } catch { return false; }
}
async function needAdmin(req, env) { return await session(req, env); }

const safe = (v, n = 5000) => String(v ?? "").trim().slice(0, n);
async function setting(env, key, fallback = "") {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return r?.value ?? fallback;
}
async function saveSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(key, String(value)).run();
}


async function pixelEvent(env, eventName, eventId, sourceUrl, customData = {}, userData = {}) {
  const pixel = await setting(env, "pixel_id");
  const token = env.META_CAPI_TOKEN;

  if (!pixel || !token) {
    console.error("CAPI configuration missing");
    return;
  }

  const rawPhone = String(userData.ph || "").replace(/\D/g, "");
  let phone = rawPhone;

  if (phone.startsWith("01")) {
    phone = "88" + phone;
  }

  const user = {
    client_ip_address: userData.client_ip_address || "",
    client_user_agent: userData.client_user_agent || ""
  };

  if (phone) {
    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(phone)
    );

    user.ph = Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }

  const body = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId,
      event_source_url: sourceUrl,
      action_source: "website",
      user_data: user,
      custom_data: customData
    }]
  };

  if (env.META_TEST_EVENT_CODE) {
    body.test_event_code = env.META_TEST_EVENT_CODE;
  }

  try {
    const response = await fetch(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(pixel)}/events?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }
    );

    const result = await response.text();

    if (!response.ok) {
      console.error("CAPI Meta API error", response.status, result);
    } else {
      console.log("CAPI Meta API response", response.status, result);
    }
  } catch (e) {
    console.error("CAPI network error", e.message);
  }
}


export default {
  async fetch(req, env) {
    const u = new URL(req.url), p = u.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

    try {
      if (p === "/api/config" && req.method === "GET") {
        return j({
          pixel_id: await setting(env, "pixel_id"),
          delivery_dhaka: Number(await setting(env, "delivery_dhaka", "80")),
          delivery_outside: Number(await setting(env, "delivery_outside", "130"))
        });
      }

      if (p === "/api/products" && req.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT * FROM products WHERE active=1 ORDER BY id DESC"
        ).all();
        return j({ products: (results || []).map(x => ({ ...x, colors: JSON.parse(x.colors || "[]") })) });
      }

      if (p === "/api/orders" && req.method === "POST") {
        const x = await req.json();
        if (!safe(x.customer_name, 120) || !/^01[0-9]{9}$/.test(safe(x.mobile, 20)) ||
            !safe(x.address, 1000) || !Array.isArray(x.items) || !x.items.length) {
          return j({ error: "নাম, সঠিক মোবাইল, ঠিকানা ও পণ্য দিন।" }, 400);
        }

        const zone = x.zone === "dhaka" ? "dhaka" : "outside";
        let subtotal = 0;
        const lines = [];
        for (const item of x.items) {
          const prod = await env.DB.prepare(
            "SELECT id,name,price,colors FROM products WHERE id=? AND active=1"
          ).bind(Number(item.product_id)).first();
          if (!prod) continue;
          const colors = JSON.parse(prod.colors || "[]");
          const color = colors.find(c => c.name === item.color);
          const qty = Math.max(1, Math.min(20, Number(item.quantity) || 1));
          if (!color) continue;
          subtotal += Number(prod.price) * qty;
          lines.push({
            product_id: prod.id, name: prod.name, price: Number(prod.price),
            color: color.name, quantity: qty
          });
        }
        if (!lines.length) return j({ error: "পণ্য/রং পাওয়া যায়নি। আবার নির্বাচন করুন।" }, 400);

        const delivery = Number(await setting(
          env, zone === "dhaka" ? "delivery_dhaka" : "delivery_outside",
          zone === "dhaka" ? "80" : "130"
        ));
        const total = subtotal + delivery;
        const eventId = crypto.randomUUID();
        const result = await env.DB.prepare(
          "INSERT INTO orders(customer_name,mobile,address,zone,items_json,subtotal,delivery_charge,total,event_id) VALUES(?,?,?,?,?,?,?,?,?)"
        ).bind(
          safe(x.customer_name, 120), safe(x.mobile, 20), safe(x.address, 1000),
          zone, JSON.stringify(lines), subtotal, delivery, total, eventId
        ).run();

       await pixelEvent(env, "Purchase", eventId, u.origin + "/", {
  currency: "BDT", value: total, content_type: "product",
  contents: lines.map(a => ({ id: String(a.product_id), quantity: a.quantity, item_price: a.price }))
}, {
  ph: safe(x.mobile, 20),
  client_ip_address: req.headers.get("CF-Connecting-IP") || "",
  client_user_agent: req.headers.get("User-Agent") || ""
});
        return j({ ok: true, order_id: result.meta.last_row_id, total, delivery_charge: delivery, event_id: eventId }, 201);
      }

      if (p === "/api/admin/login" && req.method === "POST") {
        const x = await req.json();
        if (!env.ADMIN_PASSWORD || safe(x.password, 300) !== env.ADMIN_PASSWORD) {
          return j({ error: "পাসওয়ার্ড সঠিক নয়" }, 401);
        }
        const payload = btoa(JSON.stringify({ exp: Date.now() + 8 * 60 * 60 * 1000, nonce: crypto.randomUUID() }));
        const sig = await sign(payload, env.SESSION_SECRET || "");
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": `nf_session=${payload}.${sig}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`,
            ...CORS
          }
        });
      }

      if (p === "/api/admin/logout" && req.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "nf_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
            ...CORS
          }
        });
      }

      if (p.startsWith("/api/admin/")) {
        if (!await needAdmin(req, env)) return j({ error: "Admin login required" }, 401);

        if (p === "/api/admin/products" && req.method === "GET") {
          const { results } = await env.DB.prepare("SELECT * FROM products ORDER BY id DESC").all();
          return j({ products: (results || []).map(x => ({ ...x, colors: JSON.parse(x.colors || "[]") })) });
        }

        if (p === "/api/admin/products" && req.method === "POST") {
          const x = await req.json();
          if (!safe(x.name, 180) || !Number.isFinite(Number(x.price)) || Number(x.price) < 0) {
            return j({ error: "নাম ও সঠিক দাম দিন" }, 400);
          }
          const r = await env.DB.prepare(
            "INSERT INTO products(name,description,price,colors,active) VALUES(?,?,?,?,1)"
          ).bind(
            safe(x.name, 180), safe(x.description, 3000), Number(x.price),
            JSON.stringify(Array.isArray(x.colors) ? x.colors : [])
          ).run();
          return j({ ok: true, id: r.meta.last_row_id }, 201);
        }

        const pm = p.match(/^\/api\/admin\/products\/(\d+)$/);
        if (pm && req.method === "PUT") {
          const x = await req.json();
          await env.DB.prepare(
            "UPDATE products SET name=?,description=?,price=?,colors=?,active=? WHERE id=?"
          ).bind(
            safe(x.name, 180), safe(x.description, 3000), Number(x.price),
            JSON.stringify(Array.isArray(x.colors) ? x.colors : []),
            x.active === false ? 0 : 1, Number(pm[1])
          ).run();
          return j({ ok: true });
        }

        if (pm && req.method === "DELETE") {
          const r = await env.DB.prepare("SELECT colors FROM products WHERE id=?")
            .bind(Number(pm[1])).first();
          if (r) {
            for (const c of JSON.parse(r.colors || "[]")) {
              if (c.key) {
                try { await deleteCloudinaryImage(env, c.key); }
                catch (e) { console.error("Cloudinary image delete failed", e); }
              }
            }
          }
          await env.DB.prepare("DELETE FROM products WHERE id=?").bind(Number(pm[1])).run();
          return j({ ok: true });
        }

        if (p === "/api/admin/upload" && req.method === "POST") {
          const f = await req.formData(), file = f.get("file");
          if (!file || typeof file.arrayBuffer !== "function") return j({ error: "ছবি নির্বাচন করুন" }, 400);
          if (!file.type.startsWith("image/") || file.size > 5 * 1024 * 1024) {
            return j({ error: "শুধু ৫ MB-এর মধ্যে image দিন" }, 400);
          }
          const cloud = env.CLOUDINARY_CLOUD_NAME;
          const apiKey = env.CLOUDINARY_API_KEY;
          const apiSecret = env.CLOUDINARY_API_SECRET;
          if (!cloud || !apiKey || !apiSecret) return j({ error: "Cloudinary credentials সেট করা হয়নি" }, 500);

          const timestamp = Math.floor(Date.now() / 1000);
          const signedParams = { folder: "products", timestamp };
          const signature = await cloudinarySignature(signedParams, apiSecret);
          const form = new FormData();
          form.append("file", file, file.name || "upload");
          form.append("folder", "products");
          form.append("timestamp", String(timestamp));
          form.append("api_key", apiKey);
          form.append("signature", signature);

          const response = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/upload`, {
            method: "POST",
            body: form
          });
          const data = await response.json();
          if (!response.ok) return j({ error: data.error?.message || "Cloudinary upload failed" }, 502);
          return j({ key: data.public_id, url: data.secure_url }, 201);
        }

        if (p === "/api/admin/orders" && req.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT * FROM orders ORDER BY id DESC LIMIT 300"
          ).all();
          return j({ orders: (results || []).map(o => ({ ...o, items: JSON.parse(o.items_json) })) });
        }

        const om = p.match(/^\/api\/admin\/orders\/(\d+)$/);
        if (om && req.method === "PUT") {
          const x = await req.json();
          const allowed = ["new", "confirmed", "processing", "shipped", "delivered", "cancelled"];
          if (!allowed.includes(x.status)) return j({ error: "Invalid status" }, 400);
          await env.DB.prepare("UPDATE orders SET status=? WHERE id=?").bind(x.status, Number(om[1])).run();
          return j({ ok: true });
        }

        if (p === "/api/admin/settings" && req.method === "GET") {
          return j({
            delivery_dhaka: await setting(env, "delivery_dhaka", "80"),
            delivery_outside: await setting(env, "delivery_outside", "130"),
            pixel_id: await setting(env, "pixel_id")
          });
        }

        if (p === "/api/admin/settings" && req.method === "PUT") {
          const x = await req.json();
          for (const k of ["delivery_dhaka", "delivery_outside", "pixel_id"]) {
            if (x[k] !== undefined) await saveSetting(env, k, safe(x[k], 300));
          }
          return j({ ok: true });
        }

        if (p === "/api/admin/test-event" && req.method === "POST") {
          const id = crypto.randomUUID();
          await pixelEvent(env, "PageView", id, u.origin + "/", {
            test_event_code: safe((await req.json()).test_event_code, 80)
          });
          return j({ ok: true, message: "Test event request sent (if CAPI token is configured)." });
        }

        return j({ error: "Not found" }, 404);
      }

      if (env.ASSETS) return env.ASSETS.fetch(req);
     return new Response("Infinity Global Store");
    } catch (e) {
      console.error(e);
      return j({ error: e.message || "Server error" }, 500);
    }
  }
};
