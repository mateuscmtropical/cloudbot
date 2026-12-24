function formatCompactUnit(value: number, unit: string): string {
    if (value >= 100) {
        const whole = Math.round(value);

        return `${String(whole)}${unit}`;
    }

    const fixed = value.toFixed(1)
        .replace(/\.0$/, '');

    return `${fixed}${unit}`;
}

// Formats a token count concisely for UI display (for example 850, 4.6k, 200k, 1M).
function formatTokenCount(tokens: number): string {
    const rounded = Math.round(tokens);
    const safe = Math.max(0, rounded);

    if (safe < 1_000) {
        return String(safe);
    }

    if (safe < 1_000_000) {
        return formatCompactUnit(safe / 1_000, 'k');
    }

    return formatCompactUnit(safe / 1_000_000, 'M');
}

export { formatTokenCount };
