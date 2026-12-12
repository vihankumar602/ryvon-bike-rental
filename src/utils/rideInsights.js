export const DATE_RANGES = [
  { id: '7d', label: 'Last 7 Days', days: 7 },
  { id: '30d', label: 'Last 30 Days', days: 30 },
  { id: '90d', label: 'Last 90 Days', days: 90 },
  { id: 'year', label: 'This Year', days: null },
  { id: 'all', label: 'All Time', days: null },
];

const EXCLUDED_STATUSES = new Set(['Cancelled', 'Rejected', 'Expired']);

function getBookingDate(b) {
  const raw = b?.startDate || b?.pickupDate || b?.createdAt;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function getBookingDistanceKm(b) {
  const explicit = Number(b?.distanceKm);
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
  const odoStart = Number(b?.odometerStart);
  const odoEnd = Number(b?.odometerEnd);
  if (Number.isFinite(odoStart) && Number.isFinite(odoEnd) && odoEnd > odoStart) {
    return Math.round(odoEnd - odoStart);
  }
  const days = Math.max(1, Number(b?.duration) || 1);
  return days * 220;
}

function getBookingHours(b, distanceKm) {
  const explicit = Number(b?.ridingHours);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return Math.round((distanceKm / 45) * 10) / 10;
}

function getBookingAltitude(b) {
  const text = `${b?.destCity || ''} ${b?.destination || ''} ${b?.pickupCity || ''}`.toLowerCase();
  if (/khardung|ladakh|leh|uml?ing/.test(text)) return { meters: 5359, label: b?.destCity || b?.destination || 'Ladakh Ride' };
  if (/spiti|kaza|chandratal/.test(text)) return { meters: 4270, label: b?.destCity || b?.destination || 'Spiti Ride' };
  if (/manali|rohtang|sissu/.test(text)) return { meters: 3978, label: b?.destCity || b?.destination || 'Manali Ride' };
  if (/nainital|mussoorie|shimla|gangtok|darjeeling/.test(text)) return { meters: 2280, label: b?.destCity || b?.destination || 'Himalayan Ride' };
  if (/coorg|ooty|munnar|wayanad|chikmagalur/.test(text)) return { meters: 1450, label: b?.destCity || b?.destination || 'Hill Ride' };
  return { meters: 900, label: b?.destCity || b?.destination || 'Highway Ride' };
}

function classifyRideType(b) {
  const text = `${b?.category || ''} ${b?.rideType || ''} ${b?.bikeName || ''} ${b?.destCity || ''} ${b?.destination || ''}`.toLowerCase();
  if (/off[- ]?road|trail|scram|dirt|enduro|himalayan|rally/.test(text)) return 'Off-Road Ride';
  if (/mountain|alpine|ladakh|leh|spiti|manali|nainital|shimla|coorg|ooty|munnar/.test(text)) return 'Mountain Ride';
  if (/highway|tour|cruiser|coastal|goa|jaipur|highway|expedition/.test(text)) return 'Highway Ride';
  return 'City Ride';
}

function filterByRange(validBookings, rangeId, now = new Date()) {
  const endMs = now.getTime();
  if (rangeId === 'all') {
    return { current: validBookings, previous: [] };
  }
  if (rangeId === 'year') {
    const startOfYear = new Date(now.getFullYear(), 0, 1).getTime();
    const prevYearStart = new Date(now.getFullYear() - 1, 0, 1).getTime();
    return {
      current: validBookings.filter((b) => {
        const d = getBookingDate(b);
        return d && d.getTime() >= startOfYear && d.getTime() <= endMs;
      }),
      previous: validBookings.filter((b) => {
        const d = getBookingDate(b);
        return d && d.getTime() >= prevYearStart && d.getTime() < startOfYear;
      }),
    };
  }
  const rangeDef = DATE_RANGES.find((r) => r.id === rangeId) || DATE_RANGES[1];
  const windowMs = (rangeDef.days || 30) * 86400000;
  const startMs = endMs - windowMs;
  const prevStartMs = startMs - windowMs;
  return {
    current: validBookings.filter((b) => {
      const d = getBookingDate(b);
      return d && d.getTime() >= startMs && d.getTime() <= endMs;
    }),
    previous: validBookings.filter((b) => {
      const d = getBookingDate(b);
      return d && d.getTime() >= prevStartMs && d.getTime() < startMs;
    }),
  };
}

export function computeRideInsights(bookings, rangeId = '30d', now = new Date()) {
  const safeList = Array.isArray(bookings) ? bookings : [];
  const validBookings = safeList.filter((b) => !EXCLUDED_STATUSES.has(b?.status) && !EXCLUDED_STATUSES.has(b?.bookingStatus));

  const { current, previous } = filterByRange(validBookings, rangeId, now);

  const summarize = (list) => {
    let totalDistance = 0;
    let totalHours = 0;
    let maxAlt = { meters: 0, label: '' };
    const typeCounts = {
      'City Ride': 0,
      'Highway Ride': 0,
      'Mountain Ride': 0,
      'Off-Road Ride': 0,
    };

    for (const b of list) {
      const dist = getBookingDistanceKm(b);
      const hrs = getBookingHours(b, dist);
      totalDistance += dist;
      totalHours += hrs;
      const alt = getBookingAltitude(b);
      if (alt.meters > maxAlt.meters) maxAlt = alt;
      typeCounts[classifyRideType(b)] += 1;
    }

    return {
      totalRides: list.length,
      totalDistance: Math.round(totalDistance),
      totalHours: Math.round(totalHours * 10) / 10,
      highestAltitudeMeters: maxAlt.meters,
      highestAltitudeLabel: maxAlt.label,
      typeCounts,
    };
  };

  const curr = summarize(current);
  const prev = summarize(previous);
  const allTime = summarize(validBookings);

  const ridesDeltaPct = curr.totalRides === 0
    ? 0
    : prev.totalRides === 0
      ? 100
      : Math.round(((curr.totalRides - prev.totalRides) / prev.totalRides) * 100);

  const distDeltaKm = curr.totalDistance - prev.totalDistance;
  const hoursDelta = Math.round((curr.totalHours - prev.totalHours) * 10) / 10;

  const avgSpeed = curr.totalHours > 0 ? Math.round(curr.totalDistance / curr.totalHours) : 0;
  const avgDistance = curr.totalRides > 0 ? Math.round((curr.totalDistance / curr.totalRides) * 10) / 10 : 0;
  const estCalories = curr.totalHours > 0 ? Math.round(curr.totalHours * 235) : 0;

  const rideTypes = [
    { key: 'City Ride', color: '#facc15', count: curr.typeCounts['City Ride'] },
    { key: 'Highway Ride', color: '#0ea5e9', count: curr.typeCounts['Highway Ride'] },
    { key: 'Mountain Ride', color: '#8b5cf6', count: curr.typeCounts['Mountain Ride'] },
    { key: 'Off-Road Ride', color: '#22c55e', count: curr.typeCounts['Off-Road Ride'] },
  ].map((t) => ({
    ...t,
    pct: curr.totalRides > 0 ? Math.round((t.count / curr.totalRides) * 100) : 0,
  }));

  // Build chronological series points from actual bookings in range
  const byDate = new Map();
  for (const b of current) {
    const d = getBookingDate(b);
    if (!d) continue;
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const prevEntry = byDate.get(key) || { key, label, distance: 0, rides: 0 };
    prevEntry.distance += getBookingDistanceKm(b);
    prevEntry.rides += 1;
    byDate.set(key, prevEntry);
  }
  const series = Array.from(byDate.values()).sort((a, b) => a.key.localeCompare(b.key));

  const achievements = [
    {
      id: 'first-ride',
      title: 'First Ride',
      desc: 'Complete your first RYVON motorcycle rental.',
      unlocked: allTime.totalRides >= 1,
      progressLabel: `${Math.min(allTime.totalRides, 1)} / 1 ride`,
    },
    {
      id: '100-km-club',
      title: '100 KM Club',
      desc: 'Cover 100 km across RYVON rentals.',
      unlocked: allTime.totalDistance >= 100,
      progressLabel: `${Math.min(allTime.totalDistance, 100)} / 100 km`,
    },
    {
      id: '500-km-explorer',
      title: '500 KM Explorer',
      desc: 'Cover 500 km across RYVON rentals.',
      unlocked: allTime.totalDistance >= 500,
      progressLabel: `${Math.min(allTime.totalDistance, 500)} / 500 km`,
    },
    {
      id: 'mountain-explorer',
      title: 'Mountain Explorer',
      desc: 'Complete a ride to a 2,000 m+ mountain destination.',
      unlocked: allTime.highestAltitudeMeters >= 2000,
      progressLabel: allTime.highestAltitudeMeters >= 2000 ? `${allTime.highestAltitudeMeters.toLocaleString()} m` : 'Requires 2,000 m+ destination',
    },
    {
      id: 'road-trip-champion',
      title: 'Road Trip Champion',
      desc: 'Complete 5+ rides or 1,000+ km with RYVON.',
      unlocked: allTime.totalRides >= 5 || allTime.totalDistance >= 1000,
      progressLabel: `${allTime.totalRides} / 5 rides`,
    },
  ];

  return {
    ...curr,
    ridesDeltaPct,
    distDeltaKm,
    hoursDelta,
    avgSpeed,
    avgDistance,
    estCalories,
    rideTypes,
    series,
    achievements,
    hasData: curr.totalRides > 0,
  };
}
