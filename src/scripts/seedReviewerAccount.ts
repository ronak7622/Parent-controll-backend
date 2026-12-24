import mongoose from 'mongoose';
import admin from 'firebase-admin';
import { config } from '../config/env';
import { ensureFirebaseAdminInitialized } from '../services/firebaseAuth.service';
import { User } from '../models/User';
import { Subscription } from '../models/Subscription';
import { applyEntitlement } from '../services/entitlement.service';

const REVIEWER_EMAIL = process.env.REVIEWER_EMAIL || 'reviewer@test.com';
const REVIEWER_PASSWORD = process.env.REVIEWER_PASSWORD || '';
if (!REVIEWER_PASSWORD) {
  throw new Error('REVIEWER_PASSWORD environment variable is required to run seedReviewerAccount.');
}
const REVIEWER_NAME = 'ChildProtect Reviewer Account';

async function main() {
  if (!ensureFirebaseAdminInitialized()) {
    throw new Error('Firebase Admin SDK could not be initialized. Check FIREBASE_SERVICE_ACCOUNT_JSON.');
  }
  await mongoose.connect(config.mongoUri);
  console.log('[SeedReviewer] Connected to MongoDB.');

  // 1. Create or update Firebase Auth user
  let fbUser: admin.auth.UserRecord;
  try {
    fbUser = await admin.auth().getUserByEmail(REVIEWER_EMAIL);
    fbUser = await admin.auth().updateUser(fbUser.uid, {
      password: REVIEWER_PASSWORD,
      displayName: REVIEWER_NAME,
      emailVerified: true,
      disabled: false,
    });
    console.log('[SeedReviewer] Updated existing Firebase Auth user:', fbUser.uid);
  } catch (err: any) {
    if (err?.code === 'auth/user-not-found') {
      fbUser = await admin.auth().createUser({
        email: REVIEWER_EMAIL,
        password: REVIEWER_PASSWORD,
        displayName: REVIEWER_NAME,
        emailVerified: true,
      });
      console.log('[SeedReviewer] Created Firebase Auth user:', fbUser.uid);
    } else {
      throw err;
    }
  }

  // 2. Create or update MongoDB User
  let user = await User.findOne({
    $or: [{ firebaseUid: fbUser.uid }, { email: REVIEWER_EMAIL }, { normalizedEmail: REVIEWER_EMAIL }],
  });

  if (!user) {
    user = new User({
      firebaseUid: fbUser.uid,
      email: REVIEWER_EMAIL,
      normalizedEmail: REVIEWER_EMAIL,
      emailVerified: true,
      name: REVIEWER_NAME,
      primaryProvider: 'password',
      linkedProviders: ['password'],
      isVerified: true,
      languageCode: 'en',
      timezone: 'Asia/Kolkata',
      timeZone: 'Asia/Kolkata',
    });
  } else {
    user.firebaseUid = fbUser.uid;
    user.email = REVIEWER_EMAIL;
    user.normalizedEmail = REVIEWER_EMAIL;
    user.emailVerified = true;
    user.name = REVIEWER_NAME;
    user.primaryProvider = 'password';
    if (!user.linkedProviders?.includes('password')) {
      user.linkedProviders = [...(user.linkedProviders || []), 'password'];
    }
    user.isVerified = true;
  }
  await user.save();
  const parentUserId = user._id.toString();
  console.log('[SeedReviewer] Saved MongoDB User:', parentUserId);

  // 3. Ensure 1 Month Plan is active
  const existingSub = await Subscription.findOne({ parentUserId }).lean();
  if (existingSub && existingSub.status === 'active' && new Date(existingSub.expireAt) > new Date()) {
    console.log('[SeedReviewer] Active subscription already exists, expires:', existingSub.expireAt);
  } else {
    const res = await applyEntitlement({
      parentUserId,
      type: 'plan',
      planId: 'plan_1_month',
      region: 'IN_INR',
      platform: 'app',
      paymentProvider: 'google_play',
      providerOrderId: `REVIEWER_1M_${Date.now()}`,
      autoRenew: false,
      skipNotification: true,
    });
    console.log('[SeedReviewer] Activated 1 Month Plan:', {
      status: res.subscription?.status,
      expireAt: res.subscription?.expireAt,
      orderTxnId: res.order?.txnId,
    });
  }

  await mongoose.disconnect();
  console.log('[SeedReviewer] Done.');
  process.exit(0);
}

main().catch((err) => {
  console.error('[SeedReviewer] Failed:', err);
  process.exit(1);
});
