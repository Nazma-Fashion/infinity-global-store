NAZMA FASHION — CLOUDFLARE WORKER PACKAGE

এই প্যাকেজটি Infinity Global Store থেকে সম্পূর্ণ আলাদা। এখানে কোনো পুরোনো অ্যাকাউন্ট, ডাটাবেস, টোকেন বা সেটিংস ব্যবহার করা হয়নি।

ফিচার
- বাংলা responsive storefront, product grid, color selector, cart ও checkout
- প্রতি ডিজাইনে একটিমাত্র নির্দিষ্ট দাম; রং বদলালে দাম বদলায় না
- ঢাকা/ঢাকার বাইরে আলাদা delivery fee; Admin থেকে পরিবর্তনযোগ্য
- Admin login, product add/edit/delete, color image upload (R2)
- order list ও status update
- Meta Pixel ID setting; Purchase CAPI server-side event; event_id deduplication field
- CAPI token browser-এ প্রকাশ করা হয় না; Cloudflare Worker Secret-এ রাখতে হবে

প্রয়োজনীয় Cloudflare resources
1) D1 database: nazma-fashion-db
2) R2 bucket: nazma-fashion-images
3) Worker secrets: ADMIN_PASSWORD, SESSION_SECRET, META_CAPI_TOKEN

গুরুত্বপূর্ণ: deploy করার আগে wrangler.toml-এ database_id বসাতে হবে।
D1 schema: migrations/0001_init.sql
লোকাল কমান্ড:
  npm install
  npx wrangler d1 create nazma-fashion-db
  (create command থেকে পাওয়া database_id wrangler.toml-এ বসান)
  npx wrangler r2 bucket create nazma-fashion-images
  npx wrangler d1 migrations apply nazma-fashion-db --remote
  npx wrangler secret put ADMIN_PASSWORD
  npx wrangler secret put SESSION_SECRET
  npx wrangler secret put META_CAPI_TOKEN
  npx wrangler deploy

Admin URL: https://YOUR-WORKER-URL/admin.html
দোকানের URL: https://YOUR-WORKER-URL/

Meta:
- Admin > Tracking থেকে Pixel ID বসান।
- CAPI token Worker secret META_CAPI_TOKEN হিসেবে সেট করুন।
- Pixel ID public config-এ থাকে; Access Token কখনো frontend-এ যায় না।
- Purchase ইভেন্টে একই event_id Browser Pixel ও CAPI-তে পাঠানো হয় (deduplication); event_id ডাটাবেসেও রাখা হয়।
- Events Manager Test Event code দিয়ে পরীক্ষা করার API অপশন আছে।
- এই starter-এ browser Pixel-এর PageView/ViewContent/AddToCart/InitiateCheckout/Purchase wiring আছে; live domain-এ Meta Events Manager দিয়ে যাচাই করে নেবেন।

নিরাপত্তা/পরীক্ষা:
- প্রথম login-এর পর ADMIN_PASSWORD শক্তিশালী ও অনন্য রাখুন।
- SESSION_SECRET অন্তত 32 অক্ষরের random string দিন।
- CAPI token শুধু Cloudflare Secret হিসেবে দিন।
- live করার আগে নিজের test order দিয়ে checkout, delivery charge, admin, image upload ও Meta Test Events যাচাই করুন।
