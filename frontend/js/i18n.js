/* Multi-language (UZ / RU) dictionary and helpers for Mahliyo Market */
const I18N_DICT = {
  uz: {
    search_placeholder: "Mahsulotlar va toifalarni izlash",
    nav_home: "Bosh sahifa",
    nav_catalog: "Katalog",
    nav_cart: "Savat",
    nav_fav: "Saralangan",
    nav_profile: "Kabinet",
    categories: "Kategoriyalar",
    all: "Barchasi",
    popular_products: "Ommabop mahsulotlar",
    all_products: "Barcha mahsulotlar",
    favorites_title: "Saralangan mahsulotlar",
    my_orders: "Buyurtmalarim",
    cart_title: "Savat",
    back_to_shop: "Do‘konga qaytish",
    empty_cart: "Savat bo‘sh",
    empty_orders: "Buyurtmalaringiz yo‘q",
    checkout_btn: "Buyurtma berish",
    total: "Jami",
    filter_btn: "Filterlar",
    sort_cheap: "Arzon",
    sort_new: "Yangi",
    sort_popular: "Mashhur",
    service_delivery_title: "1 kunda yetkazish",
    service_delivery_sub: "Toshkent bo‘ylab tezkor kuryer",
    service_quality_title: "Sifat kafolati",
    service_quality_sub: "Tekshirilgan asl mahsulotlar",
    status_yangi: "Yangi",
    status_tayyor: "Tayyorlanmoqda",
    status_yolda: "Yo‘lda",
    status_yetkazildi: "Yetkazildi",
    status_bekor: "Bekor qilindi",
    payment_cash: "💵 Naqd (yetkazib berishda)",
    receipt_btn: "🧾 Chek",
    receipt_title: "Elektron chek",
    receipt_print: "🖨️ Chop etish / PDF",
    receipt_telegram: "📨 Telegramga yuborish",
    receipt_sent: "Chek Telegramga yuborildi ✓",
    lang_changed: "Til: O‘zbekcha ✓",
    courier_cash_title: "Bugungi kuryer naqd hisobi",
    courier_delivered: "Bugun yetkazildi",
    courier_cash_collected: "Yig‘ilgan naqd pul",
    courier_active: "Faol buyurtmalar",
    courier_cash_expected: "Kutilayotgan naqd",
  },
  ru: {
    search_placeholder: "Искать товары и категории",
    nav_home: "Главная",
    nav_catalog: "Каталог",
    nav_cart: "Корзина",
    nav_fav: "Избранное",
    nav_profile: "Кабинет",
    categories: "Категории",
    all: "Все",
    popular_products: "Популярные товары",
    all_products: "Все товары",
    favorites_title: "Избранные товары",
    my_orders: "Мои заказы",
    cart_title: "Корзина",
    back_to_shop: "В магазин",
    empty_cart: "Корзина пуста",
    empty_orders: "У вас пока нет заказов",
    checkout_btn: "Оформить заказ",
    total: "Итого",
    filter_btn: "Фильтры",
    sort_cheap: "Дешевле",
    sort_new: "Новинки",
    sort_popular: "Популярные",
    service_delivery_title: "Доставка за 1 день",
    service_delivery_sub: "Быстрый курьер по Ташкенту",
    service_quality_title: "Гарантия качества",
    service_quality_sub: "Проверенные оригиналы",
    status_yangi: "Новый",
    status_tayyor: "Готовится",
    status_yolda: "В пути",
    status_yetkazildi: "Доставлен",
    status_bekor: "Отменён",
    payment_cash: "💵 Наличными (при получении)",
    receipt_btn: "🧾 Чек",
    receipt_title: "Электронный чек",
    receipt_print: "🖨️ Печать / PDF",
    receipt_telegram: "📨 Отправить в Telegram",
    receipt_sent: "Чек отправлен в Telegram ✓",
    lang_changed: "Язык: Русский ✓",
    courier_cash_title: "Касса курьера за сегодня",
    courier_delivered: "Доставлено сегодня",
    courier_cash_collected: "Собрано наличными",
    courier_active: "Активные заказы",
    courier_cash_expected: "Ожидается наличными",
  },
};

let currentLang = localStorage.getItem('nozanin_lang') === 'ru' ? 'ru' : 'uz';

function t(key) {
  return (I18N_DICT[currentLang] && I18N_DICT[currentLang][key]) || I18N_DICT.uz[key] || key;
}

function applyStaticTranslations() {
  const searchInp = document.getElementById('productSearch');
  if (searchInp) searchInp.placeholder = t('search_placeholder');
  const langBtn = document.getElementById('langToggleBtn');
  if (langBtn) langBtn.textContent = currentLang.toUpperCase();
  const navMap = {
    home: 'nav_home',
    catalog: 'nav_catalog',
    cart: 'nav_cart',
    favorites: 'nav_fav',
    profile: 'nav_profile',
  };
  document.querySelectorAll('#marketNav button[data-market-tab]').forEach(btn => {
    const key = navMap[btn.dataset.marketTab];
    const lbl = btn.querySelector('span:last-child');
    if (key && lbl) lbl.textContent = t(key);
  });
}

async function setAppLang(lang, syncServer = true) {
  if (lang !== 'uz' && lang !== 'ru') return;
  currentLang = lang;
  localStorage.setItem('nozanin_lang', lang);
  applyStaticTranslations();
  if (typeof render === 'function') render();
  if (syncServer && typeof INIT_DATA !== 'undefined' && INIT_DATA && typeof api === 'function') {
    try {
      await api('/api/users/me', { method: 'PATCH', body: JSON.stringify({ language: lang }) });
    } catch (e) {}
  }
}
