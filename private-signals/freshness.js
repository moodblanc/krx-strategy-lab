const MARKET_TIME_ZONES = Object.freeze({
  KRX: 'Asia/Seoul',
  US: 'America/New_York'
});

const KRX_PUBLICATION_MINUTES = 8 * 60;
const US_DAILY_BAR_READY_MINUTES = 16 * 60 + 30;

function formatDateInZone(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${value.year}-${value.month}-${value.day}`,
    minutes: Number(value.hour) * 60 + Number(value.minute)
  };
}

function isWeekday(date) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

function previousWeekday(date) {
  const cursor = new Date(`${date}T00:00:00Z`);
  do {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  } while (cursor.getUTCDay() === 0 || cursor.getUTCDay() === 6);
  return cursor.toISOString().slice(0, 10);
}

function observedUsHoliday(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() - 1);
  else if (date.getUTCDay() === 0) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function nthWeekday(year, month, weekday, nth) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  return new Date(Date.UTC(year, month - 1, 1 + ((weekday - first.getUTCDay() + 7) % 7) + 7 * (nth - 1)))
    .toISOString().slice(0, 10);
}

function lastWeekday(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0));
  last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7));
  return last.toISOString().slice(0, 10);
}

function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function usMarketHolidays(year) {
  const goodFriday = easterSunday(year);
  goodFriday.setUTCDate(goodFriday.getUTCDate() - 2);
  const dates = [
    observedUsHoliday(year, 1, 1),
    nthWeekday(year, 1, 1, 3),
    nthWeekday(year, 2, 1, 3),
    goodFriday.toISOString().slice(0, 10),
    lastWeekday(year, 5, 1),
    observedUsHoliday(year, 7, 4),
    nthWeekday(year, 9, 1, 1),
    nthWeekday(year, 11, 4, 4),
    observedUsHoliday(year, 12, 25)
  ];
  if (year >= 2022) dates.push(observedUsHoliday(year, 6, 19));
  return new Set(dates);
}

function isUsMarketSession(date) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const year = Number(date.slice(0, 4));
  return ![year - 1, year, year + 1].some((holidayYear) => usMarketHolidays(holidayYear).has(date));
}

function previousUsSession(date) {
  const cursor = new Date(`${date}T00:00:00Z`);
  do {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  } while (!isUsMarketSession(cursor.toISOString().slice(0, 10)));
  return cursor.toISOString().slice(0, 10);
}

function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function expectedLatestSessionDate(market, now = new Date()) {
  const key = String(market || '').toUpperCase();
  const timeZone = MARKET_TIME_ZONES[key];
  if (!timeZone) throw new RangeError('market must be KRX or US');

  const { date, minutes } = formatDateInZone(now, timeZone);
  const weekday = isWeekday(date);
  if (key === 'KRX') {
    const dataPublishedToday = weekday && minutes >= KRX_PUBLICATION_MINUTES;
    const previousSession = previousWeekday(date);
    return dataPublishedToday ? previousSession : previousWeekday(previousSession);
  }
  if (isUsMarketSession(date) && minutes >= US_DAILY_BAR_READY_MINUTES) return date;
  return previousUsSession(date);
}

export function assessMarketDataFreshness(lastDate, market, now = new Date()) {
  const expectedDate = expectedLatestSessionDate(market, now);
  const validDate = isValidIsoDate(lastDate);
  const key = String(market || '').toUpperCase();
  return {
    current: validDate && (key === 'US' ? String(lastDate) === expectedDate : String(lastDate) >= expectedDate),
    expectedDate
  };
}
