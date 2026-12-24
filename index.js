import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import Stripe from "stripe";
import { createRemoteJWKSet, jwtVerify } from "jose";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const app = express();

const port = process.env.PORT || 8000;
const betterAuthUrl = process.env.BETTER_AUTH_URL;

if (!betterAuthUrl) {
  throw new Error("BETTER_AUTH_URL must be configured for JWT verification.");
}
const authJwks = createRemoteJWKSet(new URL("/api/auth/jwks", betterAuthUrl));

app.use("/webhooks/stripe", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(cors());

//

const client = new MongoClient(process.env.MONGODB_URL);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
    throw err;
  }
}

// await connectToMongoDB();

const db = client.db("StyleSync");
const services = db.collection("services");
const bookings = db.collection("appointments");
const users = db.collection("user");
const sessions = db.collection("session");
const payments = db.collection("transactions");
const reviews = db.collection("reviews");

app.post("/webhooks/stripe", async (req, res) => {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers["stripe-signature"];

  if (!stripe || !webhookSecret) {
    res.status(503).send({ message: "Stripe webhook is not configured" });
    return;
  }
  if (typeof signature !== "string" || !Buffer.isBuffer(req.body)) {
    res.status(400).send({ message: "Invalid Stripe webhook request" });
    return;
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (error) {
    console.error(
      "Stripe webhook signature verification failed:",
      error instanceof Error ? error.message : "Unknown verification error",
    );
    res.status(400).send({ message: "Invalid Stripe signature" });
    return;
  }

  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    res.send({ received: true });
    return;
  }

  const checkoutSession = event.data.object;
  const bookingId = checkoutSession.metadata?.bookingId;
  const userId = checkoutSession.metadata?.userId;

  if (
    checkoutSession.payment_status !== "paid" ||
    typeof bookingId !== "string" ||
    typeof userId !== "string" ||
    !ObjectId.isValid(bookingId) ||
    !ObjectId.isValid(userId)
  ) {
    res.send({ received: true });
    return;
  }

  const bookingQuery = {
    _id: new ObjectId(bookingId),
    userId,
    status: "Confirmed",
  };
  const booking = await bookings.findOne(bookingQuery);
  if (!booking) {
    console.error("Paid Stripe session has no matching confirmed booking", {
      bookingId,
      sessionId: checkoutSession.id,
    });
    res.status(500).send({ message: "Could not match payment to booking" });
    return;
  }

  const paymentRecord = {
    sessionId: checkoutSession.id,
    status: "paid",
    customer_email:
      checkoutSession.customer_details?.email ?? checkoutSession.customer_email,
    userId,
    payment_intent:
      typeof checkoutSession.payment_intent === "string"
        ? checkoutSession.payment_intent
        : checkoutSession.payment_intent?.id,
    payment_status: checkoutSession.payment_status,
    amount_total: checkoutSession.amount_total,
    currency: checkoutSession.currency,
    payment_date: new Date(),
    bookingId,
    serviceName: booking?.serviceName,
    appointmentDate: booking?.date
      ? `${booking.date} · ${booking.time}`
      : undefined,
  };

  try {
    await payments.updateOne(
      { sessionId: checkoutSession.id },
      { $setOnInsert: paymentRecord },
      { upsert: true },
    );
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }
  }

  await bookings.updateOne(bookingQuery, {
    $set: { paymentStatus: "Paid" },
  });
  res.send({ received: true });
});

const normalizeEmail = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

const BLOCKED_ACCOUNT_MESSAGE =
  "Your account has been blocked by an administrator.";

const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).send({ message: "Unauthorized" });
  }

  const token = authHeader.split(" ")[1];
  if (!token) {
    return res.status(401).send({ message: "Unauthorized" });
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(token, authJwks));
  } catch (error) {
    return res.status(401).send({ message: "Unauthorized" });
  }

  const userId = payload.sub;
  if (typeof userId !== "string" || !ObjectId.isValid(userId)) {
    return res.status(401).send({ message: "Unauthorized" });
  }

  if (payload?.isBlocked === true || payload?.banned === true) {
    return res.status(403).send({ message: BLOCKED_ACCOUNT_MESSAGE });
  }

  req.authPayload = payload;
  req.user = {
    id: userId,
    email: normalizeEmail(payload?.email),
    name: String(payload?.name ?? "").trim(),
    role: String(payload?.role ?? "customer").trim().toLowerCase(),
  };
  next();
};

// Token এর ভিতর থেকে ইউজার বের করা 
const verifyUser = (req, res, next) => {
  const payload = req.authPayload;
  const email = normalizeEmail(payload?.email);

  if (!email) {
    return res.status(401).send({ message: "Unauthorized" });
  }

  const userId = String(payload.sub ?? "");
  if (payload?.isBlocked === true || payload?.banned === true) {
    return res.status(403).send({ message: BLOCKED_ACCOUNT_MESSAGE });
  }

  req.user = {
    id: userId,
    email,
    name: String(payload.name ?? "").trim(),
    role: String(payload.role ?? "customer").trim().toLowerCase(),
  };
  return next();
};

const isCustomerRole = (role) => role === "customer" || role === "user";
const verifyCustomer = async (req, res, next) => {
  if (!isCustomerRole(req.user?.role?.toLowerCase())) {
    res.status(403).send({ message: "Forbidden" });
    return;
  }
  next();
};

const verifyAdmin = async (req, res, next) => {
  if (req.user?.role?.toLowerCase() !== "admin") {
    res.status(403).send({ message: "Forbidden" });
    return;
  }
  next();
};

const verifyCustomerOrAdmin = async (req, res, next) => {
  const role = req.user?.role?.toLowerCase();
  if (!isCustomerRole(role) && role !== "admin") {
    res.status(403).send({ message: "Forbidden" });
    return;
  }
  next();
};

const getAuthenticatedUserId = (user) => user.id;

app.get("/users", verifyToken, verifyAdmin, async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();

  res.send(result);
});

app.patch("/users/:id/role", verifyToken, verifyAdmin, async (req, res) => {
  const { id } = req.params;
  const { role } = req.body ?? {};

  if (
    !ObjectId.isValid(id) ||
    typeof role !== "string" ||
    !["customer", "user", "admin"].includes(role.trim().toLowerCase())
  ) {
    res.status(400).send({ message: "A valid user ID and role are required." });
    return;
  }

  const targetUserId = new ObjectId(id).toString();
  if (targetUserId === getAuthenticatedUserId(req.user)) {
    res.status(403).send({ message: "You cannot change your own role." });
    return;
  }

  const targetUser = await users.findOne({ _id: new ObjectId(id) });
  if (!targetUser) {
    res.status(404).send({ message: "User not found." });
    return;
  }

  await users.updateOne(
    { _id: new ObjectId(id) },
    { $set: { role: role.trim().toLowerCase() } },
  );

  res.send({ success: true, userId: targetUserId, role: role.trim().toLowerCase() });
});

app.patch("/users/:id/block", verifyToken, verifyAdmin, async (req, res) => {
  const { id } = req.params;
  const { isBlocked } = req.body ?? {};

  if (!ObjectId.isValid(id) || typeof isBlocked !== "boolean") {
    res
      .status(400)
      .send({ message: "A valid user ID and isBlocked value are required." });
    return;
  }

  const targetUserId = new ObjectId(id).toString();
  const currentUserId = getAuthenticatedUserId(req.user);
  if (targetUserId === currentUserId) {
    res
      .status(403)
      .send({ message: "You cannot block or unblock your own account." });
    return;
  }

  const targetUser = await users.findOne(
    { _id: new ObjectId(id) },
    { projection: { role: 1 } },
  );
  if (!targetUser) {
    res.status(404).send({ message: "User not found." });
    return;
  }
  const targetRoles =
    typeof targetUser.role === "string"
      ? targetUser.role.split(",").map((role) => role.trim().toLowerCase())
      : [];
  if (targetRoles.includes("admin")) {
    res.status(403).send({ message: "Admin accounts cannot be blocked." });
    return;
  }

  const update = isBlocked
    ? {
        $set: {
          isBlocked: true,
          banned: true,
          banReason: "Blocked by an administrator",
          banExpires: null,
        },
      }
    : {
        $set: {
          isBlocked: false,
          banned: false,
          banReason: null,
          banExpires: null,
        },
      };

  await users.updateOne({ _id: new ObjectId(id) }, update);

  if (isBlocked) {
    await sessions.deleteMany({
      userId: { $in: [new ObjectId(id), targetUserId] },
    });
  }

  res.send({ success: true, userId: targetUserId, isBlocked });
});

app.get("/payments", verifyToken, verifyAdmin, async (req, res) => {
  const result = await payments.find({}).sort({ payment_date: -1 }).toArray();
  res.send(result);
});

// Test
app.get("/", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#f5f7ff">
    <title>StyleSync</title>
    <style>
      * { box-sizing: border-box; }
      body {
        min-height: 100vh;
        margin: 0;
        display: grid;
        place-items: center;
        padding: 24px;
        color: #17213d;
        background:
          radial-gradient(ellipse at 15% 15%, #dce8ff 0, transparent 38%),
          radial-gradient(ellipse at 85% 85%, #e8ddff 0, transparent 38%),
          #f5f7ff;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: min(100%, 760px);
        padding: clamp(40px, 8vw, 88px) 24px;
        text-align: center;
        background: rgba(255, 255, 255, 0.88);
        border: 1px solid rgba(255, 255, 255, 0.9);
        border-radius: 32px;
        box-shadow: 0 28px 80px rgba(37, 52, 97, 0.14);
      }
      .mark {
        display: grid;
        width: 76px;
        height: 76px;
        margin: 0 auto 24px;
        place-items: center;
        color: white;
        background: linear-gradient(135deg, #5865f2, #8b5cf6);
        border-radius: 24px;
        box-shadow: 0 12px 28px rgba(99, 91, 235, 0.3);
        font-size: 36px;
        font-weight: 750;
      }
      h1 {
        margin: 0;
        font-size: clamp(42px, 9vw, 72px);
        letter-spacing: -0.06em;
        line-height: 1;
      }
      p {
        margin: 18px 0 30px;
        color: #64708b;
        font-size: clamp(16px, 3vw, 20px);
      }
      .status {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        padding: 12px 18px;
        color: #18794e;
        background: #e9f8f0;
        border: 1px solid #d2f0df;
        border-radius: 999px;
        font-size: 15px;
        font-weight: 650;
      }
      .status::before {
        width: 9px;
        height: 9px;
        content: "";
        background: #20b26b;
        border-radius: 50%;
        box-shadow: 0 0 0 4px rgba(32, 178, 107, 0.14);
      }
    </style>
  </head>
  <body>
    <main>
      <div class="mark" aria-hidden="true">S</div>
      <h1>StyleSync</h1>
      <p>Your StyleSync workspace is ready.</p>
      <div class="status" role="status">Server is running</div>
    </main>
  </body>
</html>`);
});

// services api

const serviceFields = [
  "serviceName",
  "category",
  "description",
  "price",
  "duration",
  "status",
  "image",
];
const serviceCategories = new Set([
  "Haircut & Styling",
  "Hair Coloring",
  "Hair Treatment",
  "Facial & Skincare",
  "Makeup",
  "Manicure & Pedicure",
  "Spa & Massage",
]);

function getServiceInput(body, isUpdate = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }

  const keys = Object.keys(body);
  if (keys.some((key) => !serviceFields.includes(key))) {
    return null;
  }

  if (!isUpdate && (!("price" in body) || !("duration" in body))) {
    return null;
  }
  if (
    ("price" in body &&
      (typeof body.price !== "number" ||
        !Number.isFinite(body.price) ||
        body.price <= 0)) ||
    ("category" in body &&
      (typeof body.category !== "string" ||
        !serviceCategories.has(body.category.trim()))) ||
    ("duration" in body &&
      (!Number.isInteger(body.duration) || body.duration <= 0)) ||
    ("status" in body && !["Active", "Inactive"].includes(body.status)) ||
    ("serviceName" in body &&
      (typeof body.serviceName !== "string" || !body.serviceName.trim())) ||
    ("description" in body && typeof body.description !== "string") ||
    ("image" in body && typeof body.image !== "string") ||
    (isUpdate && keys.length === 0)
  ) {
    return null;
  }

  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      typeof value === "string" ? value.trim() : value,
    ]),
  );
}

app.post("/add-service", verifyToken, verifyAdmin, async (req, res) => {
  const serviceInput = getServiceInput(req.body);
  if (!serviceInput) {
    res.status(400).send({ message: "Invalid service details" });
    return;
  }

  const service = {
    ...serviceInput,
    status: serviceInput.status ?? "Active",
    adminId: getAuthenticatedUserId(req.user),
  };
  const result = await services.insertOne(service);
  res.status(201).send({ insertedId: result.insertedId });
});

app.get("/services", async (req, res) => {
  const search =
    typeof req.query.search === "string" ? req.query.search.trim() : "";
  const category =
    typeof req.query.category === "string" ? req.query.category.trim() : "";
  const sort = typeof req.query.sort === "string" ? req.query.sort : "default";
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 12));

  const query = { status: "Active" };
  if (category && category.toLowerCase() !== "all") {
    query.category = category;
  }
  if (search) {
    query.$or = [
      { serviceName: { $regex: search, $options: "i" } },
      { description: { $regex: search, $options: "i" } },
      { category: { $regex: search, $options: "i" } },
    ];
  }

  const sortOption =
    sort === "price-asc"
      ? { price: 1 }
      : sort === "price-desc"
        ? { price: -1 }
        : {};

  const total = await services.countDocuments(query);
  const items = await services
    .find(query)
    .sort(sortOption)
    .skip((page - 1) * limit)
    .limit(limit)
    .toArray();

  res.send({
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  });
});

app.get("/admin/services", verifyToken, verifyAdmin, async (req, res) => {
  const result = await services.find({}).toArray();
  res.send(result);
});

// একটি নির্দিষ্ট সার্ভিস পাওয়া
app.get("/services/:id", async (req, res) => {
  const id = req.params.id;
  if (!ObjectId.isValid(id)) {
    res.status(400).send({ message: "Invalid service ID" });
    return;
  }

  const query = { _id: new ObjectId(id) };
  const result = await services.findOne({ ...query, status: "Active" });
  if (!result) {
    res.status(404).send({ message: "Service not found" });
    return;
  }
  res.send(result);
});

// সার্ভিস আপডেট
app.patch("/services/:id", verifyToken, verifyAdmin, async (req, res) => {
  const id = req.params.id;
  if (!ObjectId.isValid(id)) {
    res.status(400).send({ message: "Invalid service ID" });
    return;
  }

  const serviceInput = getServiceInput(req.body, true);
  if (!serviceInput) {
    res.status(400).send({ message: "Invalid service update" });
    return;
  }

  const query = { _id: new ObjectId(id) };
  const result = await services.updateOne(query, { $set: serviceInput });
  if (result.matchedCount === 0) {
    res.status(404).send({ message: "Service not found" });
    return;
  }
  res.send(result);
});

// সার্ভিস ডিলেট
app.delete("/services/:id", verifyToken, verifyAdmin, async (req, res) => {
  const id = req.params.id;
  if (!ObjectId.isValid(id)) {
    res.status(400).send({ message: "Invalid service ID" });
    return;
  }

  const query = { _id: new ObjectId(id) };
  const result = await services.deleteOne(query);
  if (result.deletedCount === 0) {
    res.status(404).send({ message: "Service not found" });
    return;
  }
  res.send(result);
});

// booking related

function isValidBookingDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }

  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsedDate.getTime()) &&
    parsedDate.toISOString().slice(0, 10) === date
  );
}

function timeToMinutes(time) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const BANGLADESH_UTC_OFFSET = "+06:00";

// বুক করা
app.post("/bookings", verifyToken, verifyCustomer, async (req, res) => {
  const { serviceId, date, time, message = "" } = req.body ?? {};
  const startMinute = typeof time === "string" ? timeToMinutes(time) : null;

  if (
    typeof serviceId !== "string" ||
    !ObjectId.isValid(serviceId) ||
    typeof date !== "string" ||
    !isValidBookingDate(date) ||
    startMinute === null ||
    startMinute % 30 !== 0 ||
    typeof message !== "string" ||
    message.length > 500
  ) {
    res.status(400).send({ message: "Invalid booking details" });
    return;
  }

  const service = await services.findOne({ _id: new ObjectId(serviceId) });
  if (!service || service.status !== "Active") {
    res.status(404).send({ message: "Service not found or unavailable" });
    return;
  }

  const duration = Number(service.duration);
  if (!Number.isInteger(duration) || duration <= 0) {
    res.status(422).send({ message: "Service duration is invalid" });
    return;
  }

  if (startMinute + duration > 24 * 60) {
    res.status(400).send({ message: "Booking does not fit within this day" });
    return;
  }

  const slotDateTime = new Date(
    `${date}T${time}:00${BANGLADESH_UTC_OFFSET}`,
  );
  if (
    Number.isNaN(slotDateTime.getTime()) ||
    slotDateTime.getTime() <= Date.now()
  ) {
    res.status(400).send({
      message:
        "Cannot book an appointment in the past. Please select a future time.",
    });
    return;
  }

  const userId = getAuthenticatedUserId(req.user);
  const existingBookings = await bookings
    .find({
      date,
      status: { $in: ["Pending", "Confirmed"] },
      $or: [{ serviceId }, { userId }],
    })
    .project({ _id: 0, serviceId: 1, userId: 1, time: 1, duration: 1 })
    .toArray();
  const overlappingBookings = existingBookings.filter((existingBooking) => {
    const existingStart = timeToMinutes(existingBooking.time);
    if (existingStart === null) {
      return false;
    }

    const existingDuration =
      Number.isInteger(existingBooking.duration) && existingBooking.duration > 0
        ? existingBooking.duration
        : duration;
    return (
      startMinute < existingStart + existingDuration &&
      existingStart < startMinute + duration
    );
  });

  if (overlappingBookings.some((booking) => booking.userId === userId)) {
    res
      .status(409)
      .send({ message: "You already have an appointment during this time" });
    return;
  }

  if (overlappingBookings.some((booking) => booking.serviceId === serviceId)) {
    res.status(409).send({ message: "This time overlaps an existing booking" });
    return;
  }

  const occupiedSlots = Array.from(
    { length: Math.ceil(duration / 30) },
    (_, index) => startMinute + index * 30,
  );
  const booking = {
    userId,
    serviceId,
    serviceName: service.serviceName,
    servicePrice: service.price,
    date,
    time,
    duration,
    occupiedSlots,
    message: message.trim(),
    status: "Pending",
    paymentStatus: "Unpaid",
    createdAt: new Date(),
  };

  try {
    const result = await bookings.insertOne(booking);
    res.status(201).send(result);
  } catch (error) {
    if (error?.code === 11000) {
      res.status(409).send({ message: "This time is already booked" });
      return;
    }
    throw error;
  }
});

app.get(
  "/bookings/availability",
  verifyToken,
  verifyCustomerOrAdmin,
  async (req, res) => {
    const { serviceId, date } = req.query;

    if (
      typeof serviceId !== "string" ||
      !ObjectId.isValid(serviceId) ||
      typeof date !== "string" ||
      !isValidBookingDate(date)
    ) {
      res.status(400).send({ message: "Invalid service or date" });
      return;
    }

    const service = await services.findOne({ _id: new ObjectId(serviceId) });
    if (!service || service.status !== "Active") {
      res.status(404).send({ message: "Service not found or unavailable" });
      return;
    }

    const serviceDuration = Number(service.duration);
    const bookingsForDate = await bookings
      .find({
        serviceId,
        date,
        status: { $in: ["Pending", "Confirmed"] },
      })
      .project({ _id: 0, time: 1, duration: 1 })
      .toArray();
    const bookedSlots = bookingsForDate
      .map((booking) => ({
        time: booking.time,
        duration:
          Number.isInteger(booking.duration) && booking.duration > 0
            ? booking.duration
            : serviceDuration,
      }))
      .filter(
        (booking) =>
          timeToMinutes(booking.time) !== null &&
          Number.isInteger(booking.duration) &&
          booking.duration > 0,
      )
      .sort((first, second) => first.time.localeCompare(second.time));

    res.send({ bookedSlots });
  },
);

// বুকিং খোজা
app.get("/bookings", verifyToken, verifyCustomerOrAdmin, async (req, res) => {
  const query = {};
  const isAdmin = req.user.role?.toLowerCase() === "admin";

  if (isAdmin) {
    if (typeof req.query.userId === "string") {
      query.userId = req.query.userId;
    }
  } else {
    query.userId = getAuthenticatedUserId(req.user);
    if (
      req.query.userId &&
      req.query.userId !== getAuthenticatedUserId(req.user)
    ) {
      res.status(403).send({ message: "Forbidden" });
      return;
    }
  }
  if (req.query.serviceId) {
    if (
      typeof req.query.serviceId !== "string" ||
      !ObjectId.isValid(req.query.serviceId)
    ) {
      res.status(400).send({ message: "Invalid service ID" });
      return;
    }

    query.serviceId = req.query.serviceId;
  }

  const cursor = bookings.find(query);
  const result = await cursor.toArray();
  res.send(result);
});

// কাস্টমার অনুযায়ী বুকিং কাউন্ট খোজা
app.get(
  "/bookings/count",
  verifyToken,
  verifyCustomerOrAdmin,
  async (req, res) => {
    const query = {};
    const isAdmin = req.user.role?.toLowerCase() === "admin";

    if (isAdmin && typeof req.query.userId === "string") {
      query.userId = req.query.userId;
    } else {
      query.userId = getAuthenticatedUserId(req.user);
      if (
        req.query.userId &&
        req.query.userId !== getAuthenticatedUserId(req.user)
      ) {
        res.status(403).send({ message: "Forbidden" });
        return;
      }
    }

    const result = await bookings.countDocuments(query);
    res.send({ count: result });
  },
);

// স্ট্যাটাস আপডেট এর জন্য
app.patch(
  "/bookings/:id",
  verifyToken,
  verifyCustomerOrAdmin,
  async (req, res) => {
    const id = req.params.id;
    const { status } = req.body ?? {};

    if (
      !ObjectId.isValid(id) ||
      ![
        "Confirmed",
        "Cancelled",
        "Approved",
        "Completed",
        "Paid",
      ].includes(status)
    ) {
      res.status(400).send({ message: "Invalid booking update" });
      return;
    }

    const query = { _id: new ObjectId(id) };
    const fieldsToUpdate = { status };
    const isAdmin = req.user.role?.toLowerCase() === "admin";

    if (isAdmin) {
      const booking = await bookings.findOne(query);
      if (!booking) {
        res.status(404).send({ message: "Booking not found" });
        return;
      }

      if (status === "Cancelled") {
        if (
          !["Pending", "Confirmed", "Approved", "Paid"].includes(
            booking.status,
          )
        ) {
          res
            .status(400)
            .send({ message: "This appointment cannot be cancelled" });
          return;
        }
        query.status = { $in: ["Pending", "Confirmed", "Approved", "Paid"] };
        fieldsToUpdate.cancelledBy = "admin";
      } else if (status === "Completed") {
        if (
          !["Confirmed", "Approved", "Paid"].includes(booking.status)
        ) {
          res
            .status(400)
            .send({ message: "Only active appointments can be completed" });
          return;
        }
        query.status = { $in: ["Confirmed", "Approved", "Paid"] };
      } else {
        if (
          !["Pending", "Paid"].includes(booking.status) &&
          booking.status !== status
        ) {
          res
            .status(400)
            .send({ message: "This appointment cannot be updated to that status" });
          return;
        }
        query.status = { $in: ["Pending", "Paid"] };
      }
    } else {
      if (status !== "Cancelled") {
        res.status(403).send({ message: "Only admins can confirm bookings" });
        return;
      }
      query.userId = getAuthenticatedUserId(req.user);
      query.status = "Pending";
      fieldsToUpdate.cancelledBy = "user";
    }

    const result = await bookings.updateOne(query, { $set: fieldsToUpdate });
    if (result.matchedCount === 0) {
      res
        .status(404)
        .send({ message: "Booking not found or cannot be updated" });
      return;
    }
    res.send(result);
  },
);

app.delete("/bookings/:id", verifyToken, async (req, res) => {
  const id = req.params.id;
  if (!ObjectId.isValid(id)) {
    res.status(400).send({ message: "Invalid booking ID" });
    return;
  }

  const booking = await bookings.findOne({ _id: new ObjectId(id) });
  if (!booking) {
    res.status(404).send({ message: "Booking not found" });
    return;
  }

  const isOwner = booking.userId === getAuthenticatedUserId(req.user);
  if (!isOwner) {
    res.status(403).send({ message: "Forbidden" });
    return;
  }

  await bookings.deleteOne({ _id: new ObjectId(id) });
  res.send({ success: true });
});

app.post("/payment/success-verify", verifyToken, async (req, res) => {
  const { sessionId } = req.body ?? {};
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    return res
      .status(400)
      .send({ success: false, message: "Session ID is required" });
  }
  if (!stripe) {
    return res
      .status(503)
      .send({ success: false, message: "Payment service is unavailable" });
  }

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    console.error("Stripe session retrieve failed:", error.message);
    return res.status(400).send({
      success: false,
      message:
        "Invalid Stripe session or Stripe key mismatch. Use the same test/live Stripe account and secret key on the client and server.",
    });
  }

  const userId = session.metadata?.userId;
  const bookingId = session.metadata?.bookingId;

  if (
    userId !== getAuthenticatedUserId(req.user) &&
    req.user.role?.toLowerCase() !== "admin"
  ) {
    return res.status(403).send({ success: false, message: "Forbidden" });
  }
  if (session.payment_status !== "paid" || !ObjectId.isValid(bookingId)) {
    return res
      .status(400)
      .send({ success: false, message: "Payment not completed" });
  }

  const booking = await bookings.findOne({
    _id: new ObjectId(bookingId),
    userId,
  });
  if (!booking) {
    return res
      .status(404)
      .send({ success: false, message: "Appointment not found" });
  }

  res.send({
    success: true,
    bookingId,
    paid: booking.paymentStatus === "Paid",
  });
});

// reviews api
app.get("/reviews", async (req, res) => {
  const result = await reviews.find({}).toArray();
  res.send(result);
});

app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) {
    next(error);
    return;
  }
  res.status(500).send({ message: "Internal server error" });
});

if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`StyleSync app listening on port ${port}`);
  });
}

export default app;
