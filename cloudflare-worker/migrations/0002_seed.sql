-- Default categories, hero banner, store settings, and initial catalog

INSERT OR IGNORE INTO store_settings (id, store_name, tagline, city, delivery_note, phone, telegram_username, address, work_hours, delivery_fee, free_delivery_from, channel_id)
VALUES ('default', 'Mahliyo', 'Ayollar kiyimi va nafis parfyumeriya do''koni', 'Toshkent', '1 kunda yetkazish', '+998 90 000 00 00', '@Tez_ShopBot', 'Toshkent sh., Chilonzor tumani', '09:00 – 20:00', 0, 0, '');

INSERT OR IGNORE INTO categories (id, name, slug, icon, active) VALUES
  ('cat-kiyim', 'Kiyimlar', 'kiyim', '👗', 1),
  ('cat-parfyum', 'Parfyum', 'parfyum', '🌸', 1),
  ('cat-aksessuar', 'Aksessuarlar', 'aksessuar', '👜', 1),
  ('cat-poyabzal', 'Poyabzal', 'poyabzal', '👠', 1),
  ('cat-kosmetika', 'Kosmetika', 'kosmetika', '💄', 1),
  ('cat-uy', 'Uy uchun', 'uy', '🏡', 1),
  ('cat-yangi', 'Yangi kelganlar', 'yangi', '✨', 1);

INSERT OR IGNORE INTO hero_banners (id, title, subtitle, image_url, button_text, button_link, active)
VALUES ('hero-default', 'Yangi uslub, yangi kayfiyat', 'Sevimli kiyim va iforlarni bir joydan tanlang.', NULL, 'Mahsulotlarni ko''rish', '', 1);

INSERT OR IGNORE INTO products (id, name, category, emoji, description, image_url) VALUES
  ('prod-seed-1', 'Oversize sport futbolka', 'kiyim', '👗', 'Yengil va kundalik uslub uchun qulay oversize futbolka.', '/product-images/5f91b9d05f9a6fdcb4a387b1e06a3ae0.jpg'),
  ('prod-seed-2', 'Color Streetwear futbolka', 'kiyim', '👗', 'Yorqin printli, zamonaviy streetwear uslubidagi futbolka.', '/product-images/9ea436dabb5c8bee1e6bd251137606fa.jpg'),
  ('prod-seed-3', 'Pikachu print futbolka', 'kiyim', '👗', 'Yumshoq matoli, quvnoq Pikachu printli oq futbolka.', '/product-images/b0294756c946e70e9faae3b21982a2ac.jpg'),
  ('prod-seed-4', 'Yashil chiziqli kombinezon', 'kiyim', '👗', 'Yashil chiziqli, yozgi obrazlar uchun yengil kombinezon.', '/product-images/b5d3f294c4b000923516eec6a07e487a.jpg'),
  ('prod-seed-5', 'Tim Yi klassik futbolka', 'kiyim', '👗', 'Minimalistik yozuvli, kundalik kiyimga mos oq futbolka.', '/product-images/c02ebb7c5e240fbf5f832585dd060acf.jpg'),
  ('prod-seed-6', 'Moviy casual kostyum', 'kiyim', '👗', 'Sport va sayr uchun qulay moviy futbolka va shim to''plami.', '/product-images/c0d44ca3c51b58c53d9e131c07e0f4be.jpg'),
  ('prod-seed-7', 'Moviy yozgi kostyum', 'kiyim', '👗', 'Yengil matoli, dengiz bo''yidagi yozgi obraz uchun kostyum.', '/product-images/d2f4fc0d3859da895cc5fe803adc5d8e.jpg'),
  ('prod-seed-8', 'Oq oversize svitshot', 'kiyim', '👗', 'Keng bichimli, yumshoq va iliq oq svitshot.', '/product-images/e7f48cfdbdba5c341b1c98ebfa45d7b7.jpg'),
  ('prod-seed-9', 'Moviy naqshli ko''ylak', 'kiyim', '👗', 'Gulli naqshli, nafis va o''ziga xos moviy ko''ylak.', '/product-images/f6b07a493e545c524ff71e9f0854706d.jpg');

INSERT OR IGNORE INTO variants (id, product_id, label, color, price, old_price, stock_qty) VALUES
  ('var-seed-1-s-w', 'prod-seed-1', 'S', '#ffffff', 120000, 150000, 10),
  ('var-seed-1-m-w', 'prod-seed-1', 'M', '#ffffff', 120000, 150000, 10),
  ('var-seed-1-l-b', 'prod-seed-1', 'L', '#2563eb', 120000, 150000, 10),
  ('var-seed-2-s-w', 'prod-seed-2', 'S', '#ffffff', 135000, NULL, 10),
  ('var-seed-2-m-b', 'prod-seed-2', 'M', '#2563eb', 135000, NULL, 10),
  ('var-seed-3-s-w', 'prod-seed-3', 'S', '#ffffff', 95000, 115000, 10),
  ('var-seed-3-m-w', 'prod-seed-3', 'M', '#ffffff', 95000, 115000, 10),
  ('var-seed-4-s-w', 'prod-seed-4', 'S', '#16a34a', 210000, 260000, 8),
  ('var-seed-4-m-w', 'prod-seed-4', 'M', '#16a34a', 210000, 260000, 8),
  ('var-seed-5-s-w', 'prod-seed-5', 'S', '#ffffff', 110000, NULL, 10),
  ('var-seed-5-m-w', 'prod-seed-5', 'M', '#ffffff', 110000, NULL, 10),
  ('var-seed-6-m-b', 'prod-seed-6', 'M', '#2563eb', 240000, 290000, 10),
  ('var-seed-6-l-b', 'prod-seed-6', 'L', '#2563eb', 240000, 290000, 10),
  ('var-seed-7-s-b', 'prod-seed-7', 'S', '#2563eb', 195000, NULL, 10),
  ('var-seed-7-m-b', 'prod-seed-7', 'M', '#2563eb', 195000, NULL, 10),
  ('var-seed-8-m-w', 'prod-seed-8', 'M', '#ffffff', 180000, 220000, 10),
  ('var-seed-8-l-w', 'prod-seed-8', 'L', '#ffffff', 180000, 220000, 10),
  ('var-seed-9-s-b', 'prod-seed-9', 'S', '#2563eb', 225000, 280000, 10),
  ('var-seed-9-m-b', 'prod-seed-9', 'M', '#2563eb', 225000, 280000, 10);
