export interface UtcDayRange {
  start: Date;
  end: Date;
}

export function utcDayRange(databaseTime: Date): UtcDayRange {
  if (Number.isNaN(databaseTime.getTime())) {
    throw new Error("databaseTime must be a valid date");
  }
  const start = new Date(databaseTime);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}
