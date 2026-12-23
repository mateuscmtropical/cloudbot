const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

// How long something has run, such as 5s, 1m 05s or 2h 03m. A clock that runs behind the server's gives 0s.
function formatElapsed(elapsedMs: number): string {
    const seconds = Math.floor(elapsedMs / 1000);
    const totalSeconds = Math.max(0, seconds);
    const totalMinutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);

    if (totalMinutes === 0) {
        return `${String(totalSeconds)}s`;
    }

    const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR);

    if (hours === 0) {
        const restSeconds = String(totalSeconds % SECONDS_PER_MINUTE);

        return `${String(totalMinutes)}m ${restSeconds.padStart(2, '0')}s`;
    }

    const minutes = String(totalMinutes % MINUTES_PER_HOUR);

    return `${String(hours)}h ${minutes.padStart(2, '0')}m`;
}

export { formatElapsed };
