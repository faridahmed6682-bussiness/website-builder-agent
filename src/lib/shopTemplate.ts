// Multi-page BD shop template content (shop phase, 2026-12-02).
// Shared shop.js + shop.css and the six shop pages. The shop entry in
// templates.ts references these; tests import SHOP_FILES / SHOP_JS to run
// the cart logic in node:vm with a localStorage stub.
//
// Rules baked into this template (see skill bd-shop-frontend):
// - Front-end only: cart + orders live in localStorage, orders go out via
//   WhatsApp. No backend, no Firebase in this phase.
// - SHOP_CONFIG numbers are EMPTY by default — the shop owner fills them
//   in. Never a hardcoded or invented phone/payment number.
// - No placeholder text, no lorem text: neutral seed identity and
//   generic example products (Pass2 B29 — a visitor applying this
//   template must not publish claiming to be the site owner).
//   The shop owner edits SHOP_CONFIG + PRODUCTS to their own.

export const SHOP_JS = `/* আমার দোকান — শেয়ার্ড শপ স্ক্রিপ্ট (shop.js)
   দোকান সেটআপ: নিচের SHOP_CONFIG-এ আপনার নিজের নম্বরগুলো বসান।
   - whatsappNumber: অর্ডার যাবে এই WhatsApp নম্বরে (দেশের কোডসহ, যেমন 8801XXXXXXXXX)
   - bkashNumber / nagadNumber: পেমেন্ট নম্বর (খালি রাখলে ওই পেমেন্ট অপশন দেখাবে না)
   নম্বর না বসালে দোকান চলবে — শুধু ওই অপশনগুলো "এখনো বসানো হয়নি" দেখাবে। */
var SHOP_CONFIG = {
  slug: 'amar-dokan',
  shopName: 'আমার দোকান',
  whatsappNumber: '',
  bkashNumber: '',
  nagadNumber: '',
  deliveryDhaka: 60,
  deliveryOutside: 120,
  freeDeliveryOver: 1000
};

var PRODUCTS = [
  { id: 'razor-12', name: 'ডিসপোজেবল রেজার (১২ পিস)', price: 180, cat: 'grooming', pic: '🪒' },
  { id: 'razor-single', name: 'ডিসপোজেবল রেজার (১ পিস)', price: 30, cat: 'grooming', pic: '✂️' },
  { id: 'crochet-bag', name: 'হ্যান্ডমেড ক্রোশে ব্যাগ', price: 850, cat: 'fashion', pic: '👜' },
  { id: 'cushion-cover', name: 'গ্র্যানি স্কয়ার কুশন কভার', price: 650, cat: 'home', pic: '🧶' },
  { id: 'tote-bag', name: 'সানফ্লাওয়ার টোট ব্যাগ', price: 950, cat: 'fashion', pic: '🌻' },
  { id: 'bamboo-brush', name: 'বাঁশের টুথব্রাশ (৪ পিস)', price: 180, cat: 'grooming', pic: '🪥' },
  { id: 'table-runner', name: 'হ্যান্ডমেড টেবিল রানার', price: 550, cat: 'home', pic: '🏠' },
  { id: 'crochet-vest', name: 'ক্রোশে ভেস্ট', price: 1250, cat: 'fashion', pic: '🧥' }
];

var Shop = (function () {
  var memStore = {};
  function ls() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch (e) {}
    return null;
  }
  function cartKey() { return 'shop-cart-' + SHOP_CONFIG.slug + '-v1'; }
  function ordersKey() { return 'shop-orders-' + SHOP_CONFIG.slug + '-v1'; }
  function lastOrderKey() { return 'shop-last-order-' + SHOP_CONFIG.slug + '-v1'; }
  function readStore(key) {
    var s = ls();
    if (s) { try { var v = s.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
    return memStore[key] !== undefined ? memStore[key] : null;
  }
  function writeStore(key, value) {
    var s = ls();
    if (s) { try { s.setItem(key, JSON.stringify(value)); } catch (e) {} return; }
    memStore[key] = value;
  }
  function productById(id) {
    var found = PRODUCTS.filter(function (x) { return x.id === id; });
    return found.length ? found[0] : null;
  }
  function loadCart() {
    var c = readStore(cartKey());
    if (!c || typeof c !== 'object') return {};
    return c;
  }
  function saveCart(cart) { writeStore(cartKey(), cart); }
  function addToCart(id, qty) {
    var p = productById(id);
    if (!p) return loadCart();
    var q = Math.floor(Number(qty));
    if (!(q >= 1)) q = 1;
    var cart = loadCart();
    cart[id] = cart[id] || { id: p.id, name: p.name, price: p.price, qty: 0 };
    cart[id].qty += q;
    saveCart(cart);
    return cart;
  }
  function setQty(id, qty) {
    var cart = loadCart();
    var q = Math.floor(Number(qty));
    if (isNaN(q)) q = 0;
    if (q <= 0) { delete cart[id]; } else if (cart[id]) { cart[id].qty = q; }
    saveCart(cart);
    return cart;
  }
  function removeFromCart(id) {
    var cart = loadCart();
    delete cart[id];
    saveCart(cart);
    return cart;
  }
  function clearCart() { saveCart({}); }
  function cartItems() {
    var cart = loadCart();
    var items = [];
    Object.keys(cart).forEach(function (k) {
      var it = cart[k];
      if (!it) return;
      var q = Math.floor(Number(it.qty));
      if (!(q >= 1)) return;
      var p = productById(it.id);
      // R2 L4: an id that is not in PRODUCTS is dropped, never ordered
      // at its stored name/price — a tampered or stale cart entry for
      // a product the shop does not sell cannot reach buildOrder or
      // the WhatsApp message. (addToCart already refuses unknown ids.)
      if (!p) return;
      items.push({ id: it.id, name: p.name, price: p.price, qty: q });
    });
    return items;
  }
  function cartCount() {
    return cartItems().reduce(function (n, it) { return n + it.qty; }, 0);
  }
  function cartSubtotal() {
    return cartItems().reduce(function (n, it) { return n + it.price * it.qty; }, 0);
  }
  function deliveryCharge(subtotal, area) {
    if (subtotal >= SHOP_CONFIG.freeDeliveryOver) return 0;
    return area === 'dhaka' ? SHOP_CONFIG.deliveryDhaka : SHOP_CONFIG.deliveryOutside;
  }
  function cartTotal(area) {
    var sub = cartSubtotal();
    return sub + deliveryCharge(sub, area);
  }
  // R5 M2: wa.me accepts only international format without '+',
  // spaces or a leading 0 — but an owner naturally types '017…',
  // '+880…' or '8801 7123 4567'. Normalize once, here, and use the
  // result everywhere a wa.me URL is built; an unusable value
  // returns '' so the page degrades to the honest "not set" note
  // instead of a dead link. Same rules as BUSINESS_JS and the
  // salon/tuition/event starters (templates.ts).
  function normalizeWhatsAppNumber(raw) {
    var digits = String(raw || '').replace(/\\D/g, '');
    if (digits.charAt(0) === '0') digits = digits.slice(1);
    if (digits.length === 10 && digits.charAt(0) === '1') digits = '880' + digits;
    return /^8801[3-9]\\d{8}$/.test(digits) ? digits : '';
  }
  function validateOrder(form) {
    var errors = [];
    if (cartItems().length === 0) errors.push('কার্ট খালি — প্রথমে পণ্য যোগ করুন।');
    if (!form.name || !String(form.name).trim()) errors.push('নাম দিন');
    if (!/^01[3-9]\\d{8}$/.test(String(form.phone || '').trim())) errors.push('সঠিক মোবাইল নম্বর দিন (01 দিয়ে শুরু, মোট ১১ সংখ্যা)');
    if (!form.address || !String(form.address).trim()) errors.push('ঠিকানা দিন');
    if (form.area !== 'dhaka' && form.area !== 'outside') errors.push('ডেলিভারি এলাকা বাছুন');
    if (form.payment !== 'cod' && form.payment !== 'bkash' && form.payment !== 'nagad') errors.push('পেমেন্ট মাধ্যম বাছুন');
    if (form.payment === 'bkash' && !SHOP_CONFIG.bkashNumber) errors.push('বিকাশ নম্বর এখনো বসানো হয়নি');
    if (form.payment === 'nagad' && !SHOP_CONFIG.nagadNumber) errors.push('নগদ নম্বর এখনো বসানো হয়নি');
    if ((form.payment === 'bkash' || form.payment === 'nagad') && !(form.txnId && String(form.txnId).trim())) errors.push('লেনদেনের আইডি (TrxID) দিন');
    return errors;
  }
  function makeOrderId(now) {
    var d = now || new Date();
    var ymd = String(d.getFullYear()) + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
    var taken = {};
    getOrders().forEach(function (o) { taken[o.id] = true; });
    var id = '';
    for (var i = 0; i < 100; i++) {
      var rnd = String(Math.floor(1000 + Math.random() * 9000));
      id = 'ORD-' + ymd + '-' + rnd;
      if (!taken[id]) return id;
    }
    return 'ORD-' + ymd + '-' + String(Math.floor(1000 + Math.random() * 9000)) + '-' + String(Date.now() % 10000);
  }
  function buildOrder(form, now) {
    var items = cartItems();
    if (!items.length) throw new Error('কার্ট খালি — প্রথমে পণ্য যোগ করুন।');
    var subtotal = cartSubtotal();
    var delivery = deliveryCharge(subtotal, form.area);
    return {
      id: makeOrderId(now),
      items: items,
      subtotal: subtotal,
      delivery: delivery,
      total: subtotal + delivery,
      name: String(form.name).trim(),
      phone: String(form.phone).trim(),
      address: String(form.address).trim(),
      area: form.area,
      payment: form.payment,
      txnId: form.txnId ? String(form.txnId).trim() : '',
      createdAt: (now || new Date()).toISOString()
    };
  }
  function buildWhatsAppMessage(order) {
    var lines = [];
    lines.push('আসসালামু আলাইকুম, আমি অর্ডার করতে চাই।');
    lines.push('অর্ডার আইডি: ' + order.id);
    order.items.forEach(function (it) {
      lines.push('- ' + it.name + ' x ' + it.qty + ' = ৳' + (it.price * it.qty));
    });
    lines.push('পণ্যের মোট: ৳' + order.subtotal);
    lines.push('ডেলিভারি: ৳' + order.delivery);
    lines.push('সব মিলিয়ে: ৳' + order.total);
    lines.push('নাম: ' + order.name);
    lines.push('ফোন: ' + order.phone);
    lines.push('ঠিকানা: ' + order.address);
    lines.push('এলাকা: ' + (order.area === 'dhaka' ? 'ঢাকার ভেতরে' : 'ঢাকার বাইরে'));
    var pay = order.payment === 'cod' ? 'ক্যাশ অন ডেলিভারি' : (order.payment === 'bkash' ? 'বিকাশ' : 'নগদ');
    lines.push('পেমেন্ট: ' + pay + (order.txnId ? ' (TrxID: ' + order.txnId + ')' : ''));
    return lines.join('\\n');
  }
  function orderWhatsAppUrl(order) {
    var num = normalizeWhatsAppNumber(SHOP_CONFIG.whatsappNumber);
    if (!num) return '';
    return 'https://wa.me/' + num + '?text=' + encodeURIComponent(buildWhatsAppMessage(order));
  }
  function saveOrder(order) {
    var list = readStore(ordersKey());
    if (!Array.isArray(list)) list = [];
    list.push(order);
    writeStore(ordersKey(), list);
    writeStore(lastOrderKey(), order);
    return order;
  }
  function getLastOrder() { return readStore(lastOrderKey()); }
  function getOrders() { var l = readStore(ordersKey()); return Array.isArray(l) ? l : []; }
  function el(id) {
    if (typeof document === 'undefined') return null;
    return document.getElementById(id);
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  // M59: cart buttons carry the item id in data-shop-id and are bound
  // with addEventListener — never interpolated into an inline onclick
  // string, so a tampered cart id cannot break out into script.
  function bindShopButtons(box) {
    if (!box || typeof box.querySelectorAll !== 'function') return;
    var btns = box.querySelectorAll('[data-shop-action]');
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        if (typeof btn.addEventListener !== 'function') return;
        btn.addEventListener('click', function () {
          var id = btn.getAttribute ? btn.getAttribute('data-shop-id') : '';
          var action = btn.getAttribute ? btn.getAttribute('data-shop-action') : '';
          if (action === 'add') { addToCart(id); renderCartCount(); }
          else if (action === 'inc' || action === 'dec') {
            var cur = (loadCart()[id] && loadCart()[id].qty) || 0;
            setQty(id, cur + (action === 'inc' ? 1 : -1));
            renderCartPage(); renderCartCount();
          } else if (action === 'remove') { removeFromCart(id); renderCartPage(); renderCartCount(); }
        });
      })(btns[i]);
    }
  }
  function renderCartCount() {
    var n = cartCount();
    if (typeof document === 'undefined') return;
    var nodes = document.querySelectorAll('[data-cart-count]');
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = String(n);
  }
  function cardHtml(p) {
    // R2 L5: no strikethrough "old" price — none was ever verified
    // against a real past selling price. Render one only when a
    // product carries a verified old value.
    return '<div class="pic">' + p.pic + '</div><h3>' + esc(p.name) + '</h3><div class="pr">৳' + p.price + (p.old ? '<span class="old">৳' + p.old + '</span>' : '') + '</div><button type="button" data-shop-action="add" data-shop-id="' + esc(p.id) + '">কার্টে যোগ করুন</button>';
  }
  function renderProducts(gridId, opts) {
    var g = el(gridId);
    if (!g) return;
    var list = PRODUCTS.slice();
    var q = (opts && opts.q ? String(opts.q) : '').trim();
    var cat = opts && opts.cat ? opts.cat : 'all';
    var sort = opts && opts.sort ? opts.sort : '';
    if (cat !== 'all') list = list.filter(function (p) { return p.cat === cat; });
    if (q) list = list.filter(function (p) { return p.name.toLowerCase().indexOf(q.toLowerCase()) !== -1; });
    if (sort === 'low') list.sort(function (a, b) { return a.price - b.price; });
    if (sort === 'high') list.sort(function (a, b) { return b.price - a.price; });
    if (sort === 'name') list.sort(function (a, b) { return a.name.localeCompare(b.name); });
    if (!list.length) { g.innerHTML = '<p class="note">এই খোঁজে কোনো পণ্য পাওয়া যায়নি।</p>'; return; }
    var html = '';
    list.forEach(function (p) { html += '<div class="card">' + cardHtml(p) + '</div>'; });
    g.innerHTML = html;
    bindShopButtons(g);
  }
  function renderFeatured(gridId) {
    var g = el(gridId);
    if (!g) return;
    var html = '';
    PRODUCTS.slice(0, 4).forEach(function (p) { html += '<div class="card">' + cardHtml(p) + '</div>'; });
    g.innerHTML = html;
    bindShopButtons(g);
  }
  function renderCartPage() {
    var box = el('cartItems');
    if (!box) return;
    var items = cartItems();
    var total = el('cartTotal');
    var btn = el('goCheckoutBtn');
    if (!items.length) {
      box.innerHTML = 'কার্ট এখনো খালি — পছন্দের পণ্য যোগ করুন।';
      if (total) total.textContent = '';
      if (btn) btn.style.display = 'none';
      return;
    }
    var html = '';
    items.forEach(function (it) {
      html += '<div class="row"><span>' + esc(it.name) + '</span><span class="qty"><button type="button" data-shop-action="dec" data-shop-id="' + esc(it.id) + '">−</button><b>' + it.qty + '</b><button type="button" data-shop-action="inc" data-shop-id="' + esc(it.id) + '">+</button></span><span>৳' + (it.price * it.qty) + '</span><button type="button" data-shop-action="remove" data-shop-id="' + esc(it.id) + '" style="border:0;background:none;color:#b91c1c;cursor:pointer;font-size:16px">✕</button></div>';
    });
    box.innerHTML = html;
    bindShopButtons(box);
    if (total) total.textContent = 'পণ্যের মোট: ৳' + cartSubtotal() + ' (ডেলিভারি চার্জ অর্ডারের সময় যোগ হবে)';
    if (btn) btn.style.display = '';
  }
  function renderPaymentOptions() {
    var wrap = el('payOptions');
    if (!wrap) return;
    var html = '<label><input type="radio" name="payment" value="cod" checked> ক্যাশ অন ডেলিভারি</label>';
    if (SHOP_CONFIG.bkashNumber) {
      html += '<label><input type="radio" name="payment" value="bkash"> বিকাশ (' + esc(SHOP_CONFIG.bkashNumber) + ')</label>';
    } else {
      html += '<span class="note">বিকাশ: নম্বর এখনো বসানো হয়নি</span>';
    }
    if (SHOP_CONFIG.nagadNumber) {
      html += '<label><input type="radio" name="payment" value="nagad"> নগদ (' + esc(SHOP_CONFIG.nagadNumber) + ')</label>';
    } else {
      html += '<span class="note">নগদ: নম্বর এখনো বসানো হয়নি</span>';
    }
    wrap.innerHTML = html;
  }
  function renderOrderSummary() {
    var box = el('orderSummary');
    if (!box) return;
    var items = cartItems();
    if (!items.length) { box.innerHTML = '<p>কার্ট খালি — প্রথমে পণ্য যোগ করুন।</p>'; return; }
    var area = 'dhaka';
    var areaSel = el('area');
    if (areaSel && areaSel.value) area = areaSel.value;
    var sub = cartSubtotal();
    var del = deliveryCharge(sub, area);
    var html = '';
    items.forEach(function (it) { html += '<div class="row"><span>' + esc(it.name) + ' × ' + it.qty + '</span><span>৳' + (it.price * it.qty) + '</span></div>'; });
    html += '<div class="row"><span>পণ্যের মোট</span><span>৳' + sub + '</span></div>';
    html += '<div class="row"><span>ডেলিভারি (' + (area === 'dhaka' ? 'ঢাকার ভেতরে' : 'ঢাকার বাইরে') + (del === 0 ? ' — ফ্রি' : '') + ')</span><span>৳' + del + '</span></div>';
    html += '<div class="total">সব মিলিয়ে: ৳' + (sub + del) + '</div>';
    box.innerHTML = html;
  }
  function renderDeliveryInfo() {
    if (typeof document === 'undefined') return;
    var bn = function (n) { return String(n).replace(/\\d/g, function (d) { return '০১২৩৪৫৬৭৮৯'[Number(d)]; }); };
    var note = el('deliveryNote');
    if (note) note.textContent = 'ডেলিভারি চার্জ: ঢাকায় ৳' + bn(SHOP_CONFIG.deliveryDhaka) + ', ঢাকার বাইরে ৳' + bn(SHOP_CONFIG.deliveryOutside) + ' • ৳' + bn(SHOP_CONFIG.freeDeliveryOver.toLocaleString('en-US')) + '+ অর্ডারে ফ্রি ডেলিভারি';
    var dhakaOpt = el('areaDhaka');
    if (dhakaOpt) dhakaOpt.textContent = 'ঢাকার ভেতরে (৳' + bn(SHOP_CONFIG.deliveryDhaka) + ')';
    var outsideOpt = el('areaOutside');
    if (outsideOpt) outsideOpt.textContent = 'ঢাকার বাইরে (৳' + bn(SHOP_CONFIG.deliveryOutside) + ')';
    var freeNote = el('freeDeliveryNote');
    if (freeNote) freeNote.textContent = '৳' + bn(SHOP_CONFIG.freeDeliveryOver.toLocaleString('en-US')) + '+ অর্ডারে ডেলিভারি ফ্রি।';
  }
  function renderContact() {
    if (typeof document === 'undefined') return;
    var wa = el('contactWhatsApp');
    if (wa) {
      var waNum = normalizeWhatsAppNumber(SHOP_CONFIG.whatsappNumber);
      if (waNum) {
        wa.innerHTML = '<a class="btn" href="https://wa.me/' + waNum + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপে মেসেজ করুন</a>';
      } else {
        wa.innerHTML = '<p class="setup">দোকানদারের জন্য: SHOP_CONFIG-এ আপনার WhatsApp নম্বর বসান।</p>';
      }
    }
    var foot = el('footerContact');
    if (foot) {
      var parts = ['© ২০২৬ ' + SHOP_CONFIG.shopName + ' • রংপুর'];
      var footWaNum = normalizeWhatsAppNumber(SHOP_CONFIG.whatsappNumber);
      if (footWaNum) parts.push('হোয়াটসঅ্যাপ: ' + footWaNum);
      if (SHOP_CONFIG.bkashNumber) parts.push('বিকাশ: ' + SHOP_CONFIG.bkashNumber);
      if (SHOP_CONFIG.nagadNumber) parts.push('নগদ: ' + SHOP_CONFIG.nagadNumber);
      foot.textContent = parts.join(' • ');
    }
  }
  function initOrderSuccess() {
    var box = el('orderDetail');
    if (!box) return;
    var order = getLastOrder();
    if (!order) { box.innerHTML = '<p>কোনো অর্ডার পাওয়া যায়নি।</p>'; return; }
    var html = '<div class="row"><span>অর্ডার আইডি</span><b>' + esc(order.id) + '</b></div>';
    if (!SHOP_CONFIG.whatsappNumber) html += '<p class="setup">দোকানের WhatsApp নম্বর এখনো বসানো হয়নি — অর্ডারটি শুধু এই ডিভাইসে সংরক্ষিত হয়েছে, দোকানের কাছে পৌঁছায়নি। দোকানে নিজে ফোন করে জানান।</p>';
    // R4 L3: WhatsApp retry — the only send used to be the checkout
    // popup (placeOrder); if it was blocked or closed unsent, the
    // order never reached the shop and this page offered no resend.
    var wa = orderWhatsAppUrl(order);
    if (wa) html += '<p style="text-align:center;margin-top:14px"><a class="btn" href="' + esc(wa) + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপে অর্ডার পাঠান</a></p>';
    // R5 M2: a number that is set but unusable normalizes to '' —
    // say so plainly instead of leaving the customer with no resend
    // and no explanation.
    else if (SHOP_CONFIG.whatsappNumber) html += '<p class="setup">দোকানের WhatsApp নম্বরটি সঠিক ফরম্যাটে বসানো হয়নি (8801XXXXXXXXX) — অর্ডারটি শুধু এই ডিভাইসে সংরক্ষিত হয়েছে। দোকানে নিজে ফোন করে জানান।</p>';
    order.items.forEach(function (it) { html += '<div class="row"><span>' + esc(it.name) + ' × ' + it.qty + '</span><span>৳' + (it.price * it.qty) + '</span></div>'; });
    html += '<div class="row"><span>পণ্যের মোট</span><span>৳' + order.subtotal + '</span></div>';
    html += '<div class="row"><span>ডেলিভারি</span><span>৳' + order.delivery + '</span></div>';
    html += '<div class="total">সব মিলিয়ে: ৳' + order.total + '</div>';
    if (wa) html += '<p class="note">WhatsApp-এ অর্ডারটি পাঠালে দোকানদার ফোনে যোগাযোগ করে নিশ্চিত করবেন।</p>';
    box.innerHTML = html;
  }
  function initPage() {
    renderCartCount();
    renderContact();
    renderDeliveryInfo();
  }
  return {
    config: SHOP_CONFIG,
    products: PRODUCTS,
    loadCart: loadCart,
    saveCart: saveCart,
    addToCart: addToCart,
    setQty: setQty,
    removeFromCart: removeFromCart,
    clearCart: clearCart,
    cartItems: cartItems,
    cartCount: cartCount,
    cartSubtotal: cartSubtotal,
    deliveryCharge: deliveryCharge,
    cartTotal: cartTotal,
    validateOrder: validateOrder,
    normalizeWhatsAppNumber: normalizeWhatsAppNumber,
    makeOrderId: makeOrderId,
    buildOrder: buildOrder,
    buildWhatsAppMessage: buildWhatsAppMessage,
    orderWhatsAppUrl: orderWhatsAppUrl,
    saveOrder: saveOrder,
    getLastOrder: getLastOrder,
    getOrders: getOrders,
    renderCartCount: renderCartCount,
    renderProducts: renderProducts,
    renderFeatured: renderFeatured,
    renderCartPage: renderCartPage,
    renderPaymentOptions: renderPaymentOptions,
    renderOrderSummary: renderOrderSummary,
    renderContact: renderContact,
    renderDeliveryInfo: renderDeliveryInfo,
    initOrderSuccess: initOrderSuccess,
    initPage: initPage
  };
})();

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { Shop.initPage(); });
  } else {
    Shop.initPage();
  }
}
`;

export const SHOP_CSS = `*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#f0fdf4;color:#0f172a;line-height:1.6}
a{text-decoration:none;color:inherit}
header{background:#065f46;color:#fff;position:sticky;top:0;z-index:10}
.nav{max-width:1080px;margin:0 auto;padding:12px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.logo{font-size:20px;font-weight:800}
.nav-links{display:flex;gap:6px;flex-wrap:wrap}
.nav-links a{color:#d1fae5;padding:8px 12px;border-radius:999px;font-size:14px;font-weight:700}
.nav-links a.on{background:#059669;color:#fff}
.cart-btn{background:#fff;color:#065f46;border:0;padding:9px 18px;border-radius:999px;font-weight:800;cursor:pointer;font-size:14px;font-family:inherit}
.hero{background:linear-gradient(135deg,#059669,#065f46);color:#fff;text-align:center;padding:48px 20px}
.hero h1{font-size:32px;margin-bottom:8px}
.hero p{opacity:.9}
.wrap{max-width:1080px;margin:0 auto;padding:28px 20px}
.wrap h1{font-size:26px;margin-bottom:6px}
.sub{color:#475569;margin-bottom:20px}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:22px}
.filters button,.filters select,.filters input{border:1px solid #a7f3d0;background:#fff;color:#065f46;padding:9px 14px;border-radius:999px;font-weight:700;font-size:14px;font-family:inherit}
.filters button.on{background:#059669;color:#fff}
.filters input{border-radius:12px;flex:1;min-width:180px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:16px}
.card{background:#fff;border:1px solid #d1fae5;border-radius:16px;padding:18px;text-align:center}
.card .pic{font-size:52px;margin-bottom:8px}
.card h3{font-size:16px}
.card .pr{color:#059669;font-weight:800;font-size:19px;margin:6px 0}
.card .old{color:#94a3b8;text-decoration:line-through;font-size:13px;margin-left:6px}
.card button{background:#059669;color:#fff;border:0;padding:10px 20px;border-radius:999px;font-weight:700;cursor:pointer;width:100%;font-family:inherit}
.card button:hover{background:#047857}
.box{background:#fff;border:2px solid #059669;border-radius:16px;padding:20px;margin-top:8px}
.box h2{font-size:19px;margin-bottom:10px}
.row{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px dashed #d1fae5;align-items:center}
.row:last-child{border-bottom:0}
.qty{display:flex;gap:8px;align-items:center}
.qty button{width:32px;height:32px;border-radius:50%;border:1px solid #a7f3d0;background:#fff;color:#065f46;font-weight:800;cursor:pointer;font-size:16px;font-family:inherit}
.total{font-weight:800;font-size:18px;margin-top:12px;text-align:right}
.btn{display:block;background:#059669;color:#fff;border:0;padding:12px 26px;border-radius:999px;font-weight:800;cursor:pointer;width:100%;font-size:16px;font-family:inherit;margin-top:12px;text-align:center}
.btn.secondary{background:#fff;color:#065f46;border:2px solid #059669}
label{display:block;font-weight:700;margin:14px 0 4px;font-size:14px}
input[type=text],input[type=tel],select,textarea{width:100%;padding:11px 14px;border:1px solid #a7f3d0;border-radius:12px;font-size:15px;font-family:inherit;background:#fff}
.pay{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px}
.pay label{border:1px solid #a7f3d0;border-radius:12px;padding:10px 16px;cursor:pointer;margin:0;font-weight:700}
.pay input{margin-right:6px}
.note{text-align:center;color:#64748b;font-size:13px;margin-top:22px}
.setup{background:#fef9c3;border:1px solid #facc15;border-radius:12px;padding:12px 16px;font-size:14px;color:#713f12;margin:16px 0}
.err{color:#b91c1c;font-size:13px;margin-top:4px}
footer{background:#064e3b;color:#a7f3d0;text-align:center;padding:22px;font-size:13px}
@media (max-width:640px){.hero h1{font-size:26px}.grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}.nav{padding:10px 14px}}
`;

const SHOP_HEAD = (title: string, desc: string, noindex = false): string => `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#059669">
<title>${title}</title>
<meta name="description" content="${desc}">
${noindex ? '<meta name="robots" content="noindex">' : ''}
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:type" content="website">
<link rel="stylesheet" href="./shop.css">
</head>
`;

const SHOP_HEADER = (on: string): string => `<body>
<header><div class="nav"><div class="logo">🛒 আমার দোকান</div><nav class="nav-links"><a href="./index.html"${on === 'home' ? ' class="on"' : ''}>হোম</a><a href="./products.html"${on === 'products' ? ' class="on"' : ''}>পণ্য</a><a href="./cart.html"${on === 'cart' ? ' class="on"' : ''}>কার্ট (<span data-cart-count>0</span>)</a><a href="./contact.html"${on === 'contact' ? ' class="on"' : ''}>যোগাযোগ</a></nav></div></header>
`;

const SHOP_FOOTER = `<footer><div id="footerContact">© ২০২৬ আমার দোকান • রংপুর</div></footer>
<script src="./shop.js"></script>
</body>
</html>`;

export const SHOP_INDEX_HTML = SHOP_HEAD('আমার দোকান — অনলাইন শপ', 'আমার দোকান: রেজার, হ্যান্ডমেড ক্রোশে, টুথব্রাশ — ক্যাশ অন ডেলিভারিতে সারা দেশে ডেলিভারি।') + SHOP_HEADER('home') + `<div class="hero"><h1>প্রয়োজনীয় সব পণ্য এক জায়গায়</h1><p>ক্যাশ অন ডেলিভারি • সারা দেশে ডেলিভারি</p></div>
<div class="wrap">
<h2 style="font-size:20px;margin-bottom:14px">জনপ্রিয় পণ্য</h2>
<div class="grid" id="featuredGrid"></div>
<p class="note" id="deliveryNote">ডেলিভারি চার্জ: ঢাকায় ৳৬০, ঢাকার বাইরে ৳১২০ • ৳১,০০০+ অর্ডারে ফ্রি ডেলিভারি</p><!-- SHOP_CONFIG.deliveryDhaka / deliveryOutside / freeDeliveryOver — renderDeliveryInfo() overwrites this line from the config at runtime. -->
<p style="text-align:center;margin-top:16px"><a class="btn" href="./products.html" style="display:inline-block;width:auto">সব পণ্য দেখুন</a></p>
</div>
<script>document.addEventListener('DOMContentLoaded', function () { Shop.renderFeatured('featuredGrid'); });</script>
` + SHOP_FOOTER;

export const SHOP_PRODUCTS_HTML = SHOP_HEAD('সব পণ্য — আমার দোকান', 'আমার দোকানের সব পণ্য: রেজার, ক্রোশে ব্যাগ, টুথব্রাশ। সার্চ, ফিল্টার ও দাম অনুযায়ী সাজান।') + SHOP_HEADER('products') + `<div class="wrap">
<h1>সব পণ্য</h1>
<p class="sub">সার্চ করুন, ক্যাটাগরি বাছুন, দাম অনুযায়ী সাজান।</p>
<div class="filters">
<input type="text" id="searchBox" oninput="applyFilters()" aria-label="পণ্য খুঁজুন">
<button class="on" onclick="setCat('all',this)">সবগুলো</button>
<button onclick="setCat('grooming',this)">গ্রুমিং</button>
<button onclick="setCat('home',this)">হোম</button>
<button onclick="setCat('fashion',this)">ফ্যাশন</button>
<select id="sortSel" onchange="applyFilters()" aria-label="সাজান">
<option value="">সাজান</option>
<option value="low">দাম: কম থেকে বেশি</option>
<option value="high">দাম: বেশি থেকে কম</option>
<option value="name">নাম অনুযায়ী</option>
</select>
</div>
<div class="grid" id="grid"></div>
</div>
<script>
var currentCat = 'all';
function setCat(c, btn) {
  currentCat = c;
  var buttons = document.querySelectorAll('.filters button');
  for (var i = 0; i < buttons.length; i++) buttons[i].classList.remove('on');
  btn.classList.add('on');
  applyFilters();
}
function applyFilters() {
  var q = document.getElementById('searchBox').value;
  var sort = document.getElementById('sortSel').value;
  Shop.renderProducts('grid', { q: q, cat: currentCat, sort: sort });
}
document.addEventListener('DOMContentLoaded', function () { Shop.renderProducts('grid', { q: '', cat: 'all', sort: '' }); });
</script>
` + SHOP_FOOTER;

export const SHOP_CART_HTML = SHOP_HEAD('আপনার কার্ট — আমার দোকান', 'আমার দোকানের কার্ট: পণ্যের পরিমাণ বদলান, মোট দেখুন, অর্ডার করুন।', true) + SHOP_HEADER('cart') + `<div class="wrap">
<h1>আপনার কার্ট</h1>
<p class="sub">কার্ট ব্রাউজারে সংরক্ষিত থাকে — পেজ রিফ্রেশ দিলেও পণ্য হারাবে না।</p>
<div class="box"><h2>🛒 কার্টের পণ্য</h2><div id="cartItems">কার্ট এখনো খালি — পছন্দের পণ্য যোগ করুন।</div><div class="total" id="cartTotal"></div></div>
<a class="btn" id="goCheckoutBtn" href="./checkout.html">অর্ডার করুন</a>
<p style="text-align:center;margin-top:12px"><a href="./products.html">← আরও পণ্য দেখুন</a></p>
</div>
<script>document.addEventListener('DOMContentLoaded', function () { Shop.renderCartPage(); });</script>
` + SHOP_FOOTER;

export const SHOP_CHECKOUT_HTML = SHOP_HEAD('অর্ডার করুন — আমার দোকান', 'আমার দোকানে ক্যাশ অন ডেলিভারি অর্ডার করুন: নাম, ফোন, ঠিকানা দিন — বিকাশ/নগদেও পেমেন্ট করা যায়।', true) + SHOP_HEADER('cart') + `<div class="wrap">
<h1>অর্ডার করুন</h1>
<p class="sub">ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে টাকা দিন।</p>
<div class="box"><h2>অর্ডারের বিবরণ</h2><div id="orderSummary"></div></div>
<form id="orderForm" onsubmit="return placeOrder(event)">
<label for="custName">আপনার নাম</label>
<input type="text" id="custName">
<label for="custPhone">মোবাইল নম্বর</label>
<input type="tel" id="custPhone">
<small style="color:#64748b">01 দিয়ে শুরু, মোট ১১ সংখ্যা।</small>
<label for="custAddress">ঠিকানা</label>
<textarea id="custAddress" rows="3"></textarea>
<label for="area">ডেলিভারি এলাকা</label>
<select id="area" onchange="Shop.renderOrderSummary()">
<option value="dhaka" id="areaDhaka">ঢাকার ভেতরে (৳৬০)</option>
<option value="outside" id="areaOutside">ঢাকার বাইরে (৳১২০)</option>
</select>
<p class="note" id="freeDeliveryNote">৳১,০০০+ অর্ডারে ডেলিভারি ফ্রি।</p><!-- SHOP_CONFIG.freeDeliveryOver — renderDeliveryInfo() overwrites this line from the config at runtime. -->
<label>পেমেন্ট মাধ্যম</label>
<div class="pay" id="payOptions"></div>
<div id="txnWrap" style="display:none">
<label for="txnId">লেনদেনের আইডি (TrxID)</label>
<input type="text" id="txnId">
</div>
<p class="err" id="formError"></p>
<button class="btn" type="submit">অর্ডার সম্পন্ন করুন</button>
</form>
</div>
<script>
document.addEventListener('DOMContentLoaded', function () { Shop.renderPaymentOptions();
Shop.renderOrderSummary(); });
document.getElementById('payOptions').addEventListener('change', function () {
  var sel = document.querySelector('input[name="payment"]:checked');
  var wrap = document.getElementById('txnWrap');
  wrap.style.display = (sel && (sel.value === 'bkash' || sel.value === 'nagad')) ? '' : 'none';
});
function placeOrder(ev) {
  ev.preventDefault();
  var sel = document.querySelector('input[name="payment"]:checked');
  var form = {
    name: document.getElementById('custName').value,
    phone: document.getElementById('custPhone').value,
    address: document.getElementById('custAddress').value,
    area: document.getElementById('area').value,
    payment: sel ? sel.value : '',
    txnId: document.getElementById('txnId').value
  };
  var errors = Shop.validateOrder(form);
  var errBox = document.getElementById('formError');
  if (Shop.cartItems().length === 0 && errors.indexOf('কার্ট খালি — প্রথমে পণ্য যোগ করুন।') === -1) errors.unshift('কার্ট খালি — প্রথমে পণ্য যোগ করুন।');
  if (errors.length) { errBox.textContent = errors.join(' • '); return false; }
  errBox.textContent = '';
  var order = Shop.buildOrder(form);
  Shop.saveOrder(order);
  Shop.clearCart();
  var url = Shop.orderWhatsAppUrl(order);
  if (url) {
    window.open(url, '_blank');
  }
  // R5 L6: no "WhatsApp not set" note here — the old code showed
  // the waNote and navigated away in the same task, so it was
  // never visible. The note lives on order-success now (R4 L3),
  // which is where the customer actually sees it.
  window.location.href = './order-success.html';
  return false;
}
</script>
` + SHOP_FOOTER;

export const SHOP_ORDER_SUCCESS_HTML = SHOP_HEAD('অর্ডার সম্পন্ন হয়েছে — আমার দোকান', 'আপনার অর্ডারটি সম্পন্ন হয়েছে। অর্ডার আইডি ও বিবরণ এখানে দেখুন।', true) + SHOP_HEADER('cart') + `<div class="wrap">
<h1>অর্ডার সম্পন্ন হয়েছে</h1>
<p class="sub">ধন্যবাদ! আপনার অর্ডারটি সংরক্ষিত হয়েছে।</p>
<div class="box"><h2>অর্ডারের বিবরণ</h2><div id="orderDetail"></div></div>
<a class="btn" href="./index.html">আরও কিনুন</a>
</div>
<script>document.addEventListener('DOMContentLoaded', function () { Shop.initOrderSuccess(); });</script>
` + SHOP_FOOTER;

export const SHOP_CONTACT_HTML = SHOP_HEAD('যোগাযোগ — আমার দোকান', 'আমার দোকানের সাথে যোগাযোগ করুন: হোয়াটসঅ্যাপে মেসেজ করুন বা ফোন করুন।') + SHOP_HEADER('contact') + `<div class="wrap">
<h1>যোগাযোগ</h1>
<p class="sub">যেকোনো প্রশ্ন বা অর্ডারের জন্য মেসেজ করুন।</p>
<div class="box"><h2>আমার দোকান</h2>
<p>ঠিকানা: রংপুর, বাংলাদেশ</p>
<p>ডেলিভারি: সারা দেশে ক্যাশ অন ডেলিভারি</p>
<div id="contactWhatsApp" style="margin-top:16px"></div>
</div>
</div>
` + SHOP_FOOTER;

export const SHOP_FILES: Array<{ path: string; html: string }> = [
  { path: 'shop.js', html: SHOP_JS },
  { path: 'shop.css', html: SHOP_CSS },
  { path: 'products.html', html: SHOP_PRODUCTS_HTML },
  { path: 'cart.html', html: SHOP_CART_HTML },
  { path: 'checkout.html', html: SHOP_CHECKOUT_HTML },
  { path: 'order-success.html', html: SHOP_ORDER_SUCCESS_HTML },
  { path: 'contact.html', html: SHOP_CONTACT_HTML },
  { path: 'index.html', html: SHOP_INDEX_HTML },
];
