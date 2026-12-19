Mahliyo shop — backend ishga tushirish va test qilish

Ushbu hujjat loyihani lokalda yoki serverda ishga tushirish, sinovdan o'tkazish va webhook/polling rejimini qanday sozlashni ko'rsatadi.

1) Talablar
- Python 3.11+ (virtualenv tavsiya qilinadi)
- pip
- (ixtiyoriy) cloudflared (agar webhook'ni lokaldan test qilmoqchi bo'lsangiz)

2) Loyihani tayyorlash (lokalda)

cd backend
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt

3) Muhit o'zgaruvchilarini sozlash
backend/.env.example faylini .env ga nusxalang va qiymatlarni to'ldiring:

cp .env.example .env
# .env ichida BOT_TOKEN, ADMIN_TELEGRAM_IDS, DATABASE_URL va WEBAPP_URL ni to'ldiring

Muhim: .gitignore fayl backend/nozanin.db va boshqa .env fayllarni istisno qiladi, shu bois ushbu fayllar repoga push qilinmaydi.

4) DB va startup
App ishga tushganda avtomatik jadval yaratish va boshlang'ich ma'lumotlarni (kategoriyalar, adminlar va boshlang'ich mahsulotlar) kiritadi.

Lokalda sinov uchun (polling rejimi):
export USE_WEBHOOK=false
export BOT_TOKEN="123456:ABCDEF"
export ADMIN_TELEGRAM_IDS="<SIZNING_ADMIN_ID>"
export DATABASE_URL="sqlite:////absolute/path/to/backend/nozanin.db"
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload

So'ng boshqa terminalda botni ishga tushiring (polling):
. .venv/bin/activate
python -m bot.bot

5) Webhook rejimida (cloudflared bilan) — Quick test
run_local.sh (repo root) cloudflared yordamida webhook url oladi va BACKEND/.env faylini moslab ishga tushirish uchun mo'ljallangan.

Repo rootdan:
./run_local.sh
# Bu script cloudflared tunnel ishga tushiradi va uvicorn serverni ishga tushiradi. Botni webhookdan foydalangan holda ishlatish uchun .env faylida USE_WEBHOOK=true va BOT_TOKEN to'liq to'ldirilgan bo'lishi kerak.

6) Ma'lumotlar saqlanishini tekshirish
- DB fayl backend/nozanin.db ga yoziladi (agar DATABASE_URL shu faylga yo'naltirilgan bo'lsa)
- DB faylni ko'rish uchun: sqlite3 backend/nozanin.db '.schema' yoki Python orqali SessionLocal bilan so'rov yuboring

7) Testlar
backend ichida pytest mavjud. Lokal testlarni ishga tushirish:

. .venv/bin/activate
BOT_TOKEN="123456:ABCDEF" ADMIN_TELEGRAM_IDS=1 DATABASE_URL=sqlite:///./.test.db PYTHONPATH=. pytest -q

8) Muammolar va yechimlar
- Agar starteup paytida jadvallar mavjud emasligi bilan bog'liq xatolik bo'lsa, ilova endi kerakli ustunlarni tekshiradi va etishmayotgan ustunlarni qo'shadi (legacy migration guard qo'shildi).
- Agar BOT_TOKEN noto'g'ri yoki bo'sh bo'lsa, bot ishlamaydi — polling rejimida python -m bot.bot boshlaganda xatolik beradi.

9) Qo'shimcha maslahatlar
- Real-ish test uchun webhook bilan cloudflared yoki Render/Heroku kabi xizmatga joylashtirish tavsiya qilinadi.
- Ishga tushirishdan oldin .env faylni sozlang va bot tokeni hamda admin id larni tekshiring.

Agar xohlasangiz, keyingi qadamda:
- Men siz uchun .env.example ni foydalanuvchi kiritadigan qiymatlar bilan yangilab qo'yishim mumkin
- Yoki to'liq end-to-end testni (polling va webhook) birgalikda bajarib, ekranning chiqarilishini tekshirib chiqishim mumkin

