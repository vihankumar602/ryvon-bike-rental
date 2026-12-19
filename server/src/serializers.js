const { formatDateOnly, todayString } = require('./utils/dates');
const config = require('./config');

/** Same field names the existing frontend already uses for bikes. */
function serializeBike(b) {
  return {
    id: b.id,
    name: b.name,
    brand: b.brand,
    type: b.type,
    price: b.pricePerDay,
    deposit: b.deposit,
    rating: b.rating.toString(),
    fuel: b.fuel,
    transmission: b.transmission,
    available: b.available,
    imgFile: b.imgFile,
    engine: b.engine,
    power: b.power,
    torque: b.torque,
    weight: b.weight,
    seat: b.seat,
    topSpeed: b.topSpeed,
    fuelCap: b.fuelCap,
    ...b.extra, // aiMatch, dna, stars
  };
}

function serializeUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role || 'RIDER',
    phone: u.phone,
    phoneCountryCode: u.phoneCountryCode || '+91',
    phoneVerificationStatus: u.phoneVerificationStatus || (u.phoneVerified ? 'VERIFIED' : u.phone ? 'PENDING' : 'NOT_ADDED'),
    licenseNumber: u.licenseNumber,
    location: u.location || null,
    gender: u.gender || null,
    emergencyName: u.emergencyName || null,
    emergencyRelation: u.emergencyRelation || null,
    emergencyPhone: u.emergencyPhone || null,
    notifySms: Boolean(u.notifySms),
    notifyEmail: u.notifyEmail !== undefined ? Boolean(u.notifyEmail) : true,
    avatar: u.avatar,
    emailVerified: Boolean(u.emailVerified),
    emailVerifiedAt: u.emailVerifiedAt ? u.emailVerifiedAt.toISOString() : null,
    phoneVerified: Boolean(u.phoneVerified),
    phoneVerifiedAt: u.phoneVerifiedAt ? u.phoneVerifiedAt.toISOString() : null,
    mfaEnabled: Boolean(u.mfaEnabled),
    createdAt: u.createdAt.toISOString(),
  };
}

/** Upcoming / Active / Completed are derived from dates; only CONFIRMED / CANCELLED are stored. */
function derivedStatus(booking, today = todayString(config.timezone)) {
  if (booking.status === 'CANCELLED' || booking.operationalStatus === 'CANCELLED') return 'Cancelled';
  if (booking.operationalStatus === 'REJECTED') return 'Rejected';
  if (booking.operationalStatus === 'HOLD_EXPIRED') return 'Expired';
  const start = formatDateOnly(booking.startDate);
  const end = formatDateOnly(booking.endDate);
  if (start > today) return 'Upcoming';
  if (end < today) return 'Completed';
  return 'Active';
}

/** Field names follow the booking objects the frontend already builds (id, bikeName, pickupCity, ...). */
function serializeBooking(b, today) {
  return {
    id: b.id,
    status: derivedStatus(b, today),
    operationalStatus: b.operationalStatus || 'PENDING_ELIGIBILITY',
    holdExpiresAt: b.holdExpiresAt ? b.holdExpiresAt.toISOString() : null,
    bikeId: b.bikeId,
    assetId: b.assetId || null,
    assetRegistration: b.asset ? b.asset.registrationNumber : null,
    bikeName: b.bike ? b.bike.name : undefined,
    bikeCategory: b.bike ? b.bike.type : undefined,
    bikeEngine: b.bike ? b.bike.engine : undefined,
    bikePower: b.bike ? b.bike.power : undefined,
    bikeImgFile: b.bike ? b.bike.imgFile : undefined,
    pickupCity: b.pickupHub,
    destCity: b.destination,
    source: b.source,
    startDate: formatDateOnly(b.startDate),
    endDate: formatDateOnly(b.endDate),
    pickupTime: b.pickupTime,
    duration: b.days,
    dailyRate: b.dailyRate,
    rental: b.rentalAmount,
    extras: b.extras,
    extrasTotal: b.extrasAmount,
    discount: b.discountAmount,
    couponCode: b.couponCode,
    sanitization: b.serviceFee,
    gst: b.gstAmount,
    total: b.totalAmount,
    deposit: b.depositAmount,
    paymentMode: b.paymentMode,
    paymentStatus: b.paymentStatus,
    agreementVersion: b.agreementAcceptance ? b.agreementAcceptance.version : null,
    agreementAcceptedAt: b.agreementAcceptance ? b.agreementAcceptance.acceptedAt.toISOString() : null,
    rejectedReason: b.rejectedReason || null,
    cancellationReason: b.cancellationReason || null,
    bookingDate: formatDateOnly(b.createdAt),
    createdAt: b.createdAt.toISOString(),
    cancelledAt: b.cancelledAt ? b.cancelledAt.toISOString() : null,
  };
}

module.exports = { serializeBike, serializeUser, serializeBooking, derivedStatus };
