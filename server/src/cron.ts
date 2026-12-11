// 2.9: the times of a schedule of a workflow, as cron says them: five fields (minute, hour, day of the month, month,
// day of the week), each `*`, a number, a range `a-b`, a list `a,b` and a step `*/n` or `a-b/n`. Read in a time zone of
// the IANA database (Europe/Rome); the day of the week is 0-6 from Sunday (7 is Sunday too). As in cron, when both days
// are given (neither is `*`) a time matches either.

const FIELDS: Array<{ min: number; max: number }> = [
    { min: 0, max: 59 },
    { min: 0, max: 23 },
    { min: 1, max: 31 },
    { min: 1, max: 12 },
    { min: 0, max: 7 },
];

export type Cron = { sets: Array<Set<number>>; anyDay: boolean; anyWeekday: boolean };

function field(text: string, { min, max }: { min: number; max: number }): Set<number> | null {
    const values = new Set<number>();
    for (const part of text.split(',')) {
        const match = part.match(/^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/);
        if (!match) return null;
        const from = match[1] === '*' ? min : Number(match[2]);
        const to = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : from;
        const step = match[4] !== undefined ? Number(match[4]) : 1;
        if (from < min || to > max || from > to || step < 1) return null;
        for (let value = from; value <= to; value += step) values.add(value);
    }
    return values;
}

/** An expression of five fields, read; null when it is not one. */
export function parseCron(expression: string): Cron | null {
    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5) return null;
    const sets: Array<Set<number>> = [];
    for (const [index, part] of parts.entries()) {
        const set = field(part, FIELDS[index]!);
        if (!set) return null;
        sets.push(set);
    }
    if (sets[4]!.has(7)) sets[4]!.add(0);
    return { sets, anyDay: parts[2] === '*', anyWeekday: parts[4] === '*' };
}

/** Whether a time zone is one the runtime knows. */
export function isTimeZone(zone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The minute, hour, day, month and day of the week of a time, in a time zone. */
export function partsIn(at: number, zone: string): { minute: number; hour: number; day: number; month: number; weekday: number; key: string } {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short',
    }).formatToParts(new Date(at)).map((part) => [part.type, part.value]));
    const minute = Number(parts.minute);
    const hour = Number(parts.hour) % 24;
    const day = Number(parts.day);
    const month = Number(parts.month);
    return { minute, hour, day, month, weekday: WEEKDAYS[parts.weekday ?? 'Sun'] ?? 0, key: `${parts.year}-${month}-${day}T${hour}:${minute}` };
}

/** Whether a time falls in a minute of the expression, read in the time zone. */
export function cronMatches(cron: Cron, at: number, zone: string): boolean {
    const time = partsIn(at, zone);
    const [minutes, hours, days, months, weekdays] = cron.sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
    if (!minutes.has(time.minute) || !hours.has(time.hour) || !months.has(time.month)) return false;
    const dayOk = days.has(time.day);
    const weekdayOk = weekdays.has(time.weekday);
    if (cron.anyDay && cron.anyWeekday) return true;
    if (cron.anyDay) return weekdayOk;
    if (cron.anyWeekday) return dayOk;
    return dayOk || weekdayOk;
}
