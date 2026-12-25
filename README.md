# PULSE — Stock News & Breakout Alerts

שרת Node בלי תלויות npm. חדשות Finviz/Yahoo, סורק פריצות, התראות טלגרם/מייל, יומן paper-tracking.

## מה חדש ב-3.1.0 (שלב 1)
- **סריקה אוטומטית** של סורק הפריצות כל 3 דקות בשעות מסחר ארה"ב (04:00–20:00 ET, ימי חול, כולל פרה-מרקט). מועמדת חדשה שלא נראתה היום → התראה + הוספה אוטומטית ליומן.
- **התראות טלגרם** אם מוגדר, אחרת מייל Gmail במנגנון הקיים.
- **שמירת מצב** ל-`pulse-state.json` (יומן, הגדרות, מועמדות שנראו) — restart לא מוחק. סיסמת Gmail לא נשמרת לדיסק.
- **אבטחה:** `PULSE_TOKEN` מגן על endpoints של כתיבה (`POST /alerts/*`, `/journal/*`, `/screener/scan-now`) דרך header `X-Pulse-Token`. בלי טוקן ב-env הכתיבה נשארת פתוחה כמו קודם. `CORS_ORIGIN` מגביל CORS ל-origin אחד.
- `manifest.json` + `icon.svg` ל-PWA.
- Endpoints חדשים: `GET /screener/status`, `POST /screener/scan-now`.

## משתני סביבה (Render → Environment)
| משתנה | תיאור |
|---|---|
| `GMAIL_USER`, `GMAIL_PASS`, `ALERT_TO` | התראות מייל (סיסמת אפליקציה של Gmail) |
| `WATCHLIST` | רשימת מעקב, מופרדת בפסיקים (ברירת מחדל NVDA,AAPL,TSLA) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | התראות טלגרם (קודמות למייל) |
| `PULSE_TOKEN` | טוקן לכתיבה — מומלץ להגדיר |
| `CORS_ORIGIN` | אופציונלי: הגבלת CORS, למשל כתובת ה-PWA |
| `SCAN_INTERVAL_MS` | מרווח סריקה, ברירת מחדל 180000 (3 דקות) |
| `PULSE_STATE_FILE` | נתיב קובץ מצב, ברירת מחדל `./pulse-state.json` |
| `PORT` | ברירת מחדל 3001 |

> שים לב: ב-Render חינמי הדיסק זמני — קובץ המצב שורד restart של התהליך אבל לא deploy חדש. לשמירה קבועה צריך דיסק מתמשך או DB (שלב הבא).

## הגדרת טלגרם
1. בטלגרם, דבר עם `@BotFather` → `/newbot` → קבל טוקן.
2. שלח הודעה לבוט שלך, ואז פתח `https://api.telegram.org/bot<TOKEN>/getUpdates` ומצא את `chat.id`.
3. הגדר ב-Render: `TELEGRAM_BOT_TOKEN` ו-`TELEGRAM_CHAT_ID`.

## טוקן בממשק
אם הגדרת `PULSE_TOKEN`, שמור אותו פעם אחת בדפדפן של ה-PWA:
```js
localStorage.setItem("pulse_token", "הטוקן-שלך")
```

## הרצה מקומית
```bash
node server.js
# בדיקה: curl localhost:3001/screener/status
```
