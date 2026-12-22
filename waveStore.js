// waveStore.js
const WAVE_DURATION_MS = 15 * 60 * 1000;
const FREE_DELIVERY_THRESHOLD = 3;

const waves = [
  {
    id: "wave_blockB_rolls",
    hostel: "Hostel Block B Gate",
    restaurantName: "Rolls & Bowls Express",
    distanceKm: 1.4,
    closesAt: Date.now() + 9 * 60 * 1000,
    minOrdersForFreeDelivery: FREE_DELIVERY_THRESHOLD,
    orders: [
      { bagCode: "B-01", student: "Aarav (Rm 214)", item: "Paneer Tikka Roll", price: 155 },
      { bagCode: "B-02", student: "Riya (Rm 308)", item: "Chilli Garlic Noodles", price: 170 },
      { bagCode: "B-03", student: "Kabir (Rm 119)", item: "Peri Peri Fries + Dip", price: 135 },
    ],
  },
  {
    id: "wave_blockB_biryani",
    hostel: "Hostel Block B Gate",
    restaurantName: "Behrouz / Campus Biryani House",
    distanceKm: 1.8,
    closesAt: Date.now() + 12 * 60 * 1000,
    minOrdersForFreeDelivery: FREE_DELIVERY_THRESHOLD,
    orders: [
      { bagCode: "B-04", student: "Meera (Rm 402)", item: "Subz Dum Biryani Mini", price: 179 },
      { bagCode: "B-05", student: "Dev (Rm 211)", item: "Chicken Kebab Roll", price: 185 },
    ],
  },
];

export function listWaves(hostel) {
  const now = Date.now();
  return waves
    .filter((w) => !hostel || w.hostel === hostel)
    .map((w) => {
      // Auto-reset expired demo waves so countdown timers never stall at 00:00
      if (w.closesAt <= now) w.closesAt = now + WAVE_DURATION_MS;
      const joined = w.orders.length;
      const freeDeliveryUnlocked = joined >= w.minOrdersForFreeDelivery;
      return {
        ...w,
        joined,
        secondsRemaining: Math.max(0, Math.floor((w.closesAt - now) / 1000)),
        freeDeliveryUnlocked,
        deliveryFee: freeDeliveryUnlocked ? 0 : 25,
        estimatedRiderSavingsPct: joined >= 3 ? 60 : 35,
      };
    });
}

export function joinWave(waveId, { student, item, price }) {
  const wave = waves.find((w) => w.id === waveId);
  if (!wave) return null;
  const bagCode = `B-0${wave.orders.length + 1}`;
  wave.orders.push({ bagCode, student, item, price: Number(price) });
  return {
    bagCode,
    wave: listWaves().find((w) => w.id === waveId),
  };
}

export function getBatchManifest(waveId) {
  const wave = waves.find((w) => w.id === waveId) || waves[0];
  return {
    batchId: `CW-${wave.id.slice(-4).toUpperCase()}-${new Date().getHours()}00`,
    dropRackPin: wave.hostel,
    restaurant: wave.restaurantName,
    riderCountBefore: wave.orders.length,
    riderCountAfter: 1,
    gateWaitMinsBefore: wave.orders.length * 6,
    gateWaitMinsAfter: 4,
    qrPayload: `SWIGGY-WAVE|${wave.id}|BAGS:${wave.orders.length}`,
    bags: wave.orders,
  };
}