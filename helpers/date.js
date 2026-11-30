/**
 * Date/Time helper with Asia/Jakarta timezone support
 */

const JAKARTA_TZ = 'Asia/Jakarta';

/**
 * Get current date in Asia/Jakarta timezone as YYYY-MM-DD string
 */
function getTodayJakarta() {
    const now = new Date();
    const jakartaDate = new Date(now.toLocaleString('en-US', { timeZone: JAKARTA_TZ }));
    return jakartaDate.toISOString().split('T')[0];
}

/**
 * Get current datetime in Asia/Jakarta timezone
 */
function getNowJakarta() {
    const now = new Date();
    return new Date(now.toLocaleString('en-US', { timeZone: JAKARTA_TZ }));
}

/**
 * Parse date string and return Date object in Jakarta timezone
 */
function parseJakartaDate(dateStr) {
    // dateStr expected as YYYY-MM-DD
    const [year, month, day] = dateStr.split('-').map(Number);
    // Create date at noon Jakarta time to avoid DST edge cases
    return new Date(Date.UTC(year, month - 1, day, 5, 0, 0)); // 12:00 Jakarta = 05:00 UTC
}

/**
 * Format date as YYYY-MM-DD in Jakarta timezone
 */
function formatJakartaDate(date) {
    const jakartaDate = new Date(date.toLocaleString('en-US', { timeZone: JAKARTA_TZ }));
    return jakartaDate.toISOString().split('T')[0];
}

/**
 * Add months to a date in Jakarta timezone
 */
function addMonthsJakarta(date, months) {
    const jakartaDate = new Date(date.toLocaleString('en-US', { timeZone: JAKARTA_TZ }));
    jakartaDate.setMonth(jakartaDate.getMonth() + months);
    return jakartaDate;
}

/**
 * Check if today (Jakarta) is on or after the 25th
 * Used for rolling billing auto-switch logic
 */
function isOnOrAfter25thJakarta() {
    const jakartaDate = getNowJakarta();
    return jakartaDate.getDate() >= 25;
}

/**
 * Get isolation date for current/next month in Jakarta timezone
 */
function getIsolationDate(isolationDay) {
    const today = getNowJakarta();
    const currentDay = today.getDate();
    const currentMonth = today.getMonth();
    const currentYear = today.getFullYear();

    let targetMonth = currentMonth;
    let targetYear = currentYear;

    if (currentDay > isolationDay) {
        targetMonth++;
        if (targetMonth > 11) {
            targetMonth = 0;
            targetYear++;
        }
    }

    // Return as YYYY-MM-DD string
    return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(isolationDay).padStart(2, '0')}`;
}

module.exports = {
    JAKARTA_TZ,
    getTodayJakarta,
    getNowJakarta,
    parseJakartaDate,
    formatJakartaDate,
    addMonthsJakarta,
    isOnOrAfter25thJakarta,
    getIsolationDate
};