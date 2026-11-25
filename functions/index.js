const functions = require('firebase-functions');
const admin = require('firebase-admin');
const Stripe = require('stripe');

admin.initializeApp();

const METER_PRICE_ID = process.env.STRIPE_METER_PRICE_ID || 'price_1Sf3OjJmX9VkIHA6i6tCmgeT';
const GOLD_PRICE_ID = process.env.STRIPE_GOLD_PRICE_ID || 'price_1SgZkvJmX9VkIHA6tTa42iTY';

function getStripe() {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
        throw new functions.https.HttpsError('failed-precondition', 'Configuration Stripe manquante côté serveur.');
    }
    return new Stripe(secretKey);
}

function getAuthContext(dataOrRequest, context) {
    const auth = context?.auth || dataOrRequest?.auth;
    if (!auth || !auth.uid) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentification requise.');
    }
    return auth;
}

function normalizeText(value) {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Calcule et valide les coûts côté serveur pour éviter toute manipulation client.
 */
function computeStorePricing(payload) {
    const enableCashback = Boolean(payload.enableCashback);
    const enableVisibilityBoost = Boolean(payload.enableVisibilityBoost);
    const enablePremiumAdBoost = enableCashback && Boolean(payload.enablePremiumAdBoost);
    const enableGoldStore = enableCashback && Boolean(payload.enableGoldStore);

    let cashbackRate = 0.0;
    if (enableCashback) {
        const parsedRate = Number(payload.cashbackRate);
        if (!Number.isFinite(parsedRate) || parsedRate < 1 || parsedRate > 100) {
            throw new functions.https.HttpsError('invalid-argument', 'Le taux de cashback doit être compris entre 1% et 100%.');
        }
        cashbackRate = Math.round(parsedRate * 100) / 100;
    }

    let multiplier = 1.0;
    let fixedCost = 0.0;
    if (enableVisibilityBoost) {
        const parsedMultiplier = Number(payload.selectedMultiplier);
        if (!Number.isFinite(parsedMultiplier) || parsedMultiplier < 1.2 || parsedMultiplier > 1.6) {
            throw new functions.https.HttpsError('invalid-argument', 'Multiplicateur de visibilité invalide (1.2 à 1.6).');
        }
        multiplier = Math.round(parsedMultiplier * 10) / 10;
        const step = Math.round((multiplier - 1.1) * 10);
        const sliderCost = Math.min(10.0, Math.max(2.0, step * 2.0));
        fixedCost += sliderCost;
    }

    if (enableGoldStore) {
        fixedCost += 5.0;
    }

    const commissionPercent = enablePremiumAdBoost ? 0.40 : 0.25;
    const variableFeePer100 = Math.round((cashbackRate + cashbackRate * commissionPercent) * 100) / 100;

    return {
        enableCashback,
        cashbackRate,
        enableVisibilityBoost,
        multiplier,
        enablePremiumAdBoost,
        enableGoldStore,
        monthlyFixedCost: Math.round(fixedCost * 100) / 100,
        variableFeePer100,
    };
}

async function assertStoreUnique(ownerId, name, address) {
    const existingSnap = await admin.firestore()
        .collection('stores')
        .where('owner_id', '==', ownerId)
        .get();

    const targetName = normalizeText(name);
    const targetAddress = normalizeText(address);

    const duplicate = existingSnap.docs.some((docSnap) => {
        const d = docSnap.data();
        return normalizeText(d.name) === targetName && normalizeText(d.address) === targetAddress;
    });

    if (duplicate) {
        throw new functions.https.HttpsError('already-exists', 'Un magasin avec ce nom et cette adresse existe déjà sur votre compte.');
    }
}

// ════════════════════════════════════════════════════════════════════════════
// 💳 FONCTION 0 : INITIALISATION DU SETUP INTENT (PaymentElement)
// ════════════════════════════════════════════════════════════════════════════
exports.createStoreSetupIntent = functions.https.onCall(async (dataOrRequest, context) => {
    const auth = getAuthContext(dataOrRequest, context);
    const data = dataOrRequest?.data || dataOrRequest || {};
    const stripe = getStripe();

    const email = auth.token?.email || data.email || undefined;

    try {
        const customer = await stripe.customers.create({
            email,
            metadata: { firebase_uid: auth.uid },
        });

        const setupIntent = await stripe.setupIntents.create({
            customer: customer.id,
            automatic_payment_methods: { enabled: true },
            usage: 'off_session',
            metadata: { firebase_uid: auth.uid },
        });

        return {
            clientSecret: setupIntent.client_secret,
            setupIntentId: setupIntent.id,
            customerId: customer.id,
        };
    } catch (error) {
        console.error('❌ Erreur createStoreSetupIntent:', error.message);
        throw new functions.https.HttpsError('internal', 'Impossible d’initialiser le module de paiement.');
    }
});

// ════════════════════════════════════════════════════════════════════════════
// 🏪 FONCTION 1 : CRÉATION ATOMIQUE DU MAGASIN (Stripe + Firestore)
// ════════════════════════════════════════════════════════════════════════════
exports.createStripeShop = functions.https.onCall(async (dataOrRequest, context) => {
    const auth = getAuthContext(dataOrRequest, context);
    const data = dataOrRequest?.data || dataOrRequest || {};
    const stripe = getStripe();

    const setupIntentId = String(data.setupIntentId || '').trim();
    const customerId = String(data.customerId || '').trim();
    const name = String(data.name || '').trim();
    const address = String(data.address || '').trim();
    const phone = String(data.phone || '').trim();
    const category = String(data.category || '').trim();
    const description = String(data.description || '').trim();
    const acceptTerms = data.acceptTerms === true;
    const lat = Number(data.lat);
    const lng = Number(data.lng);
    const loyaltyRules = Array.isArray(data.loyaltyRules) ? data.loyaltyRules : [];

    if (!setupIntentId || !customerId) {
        throw new functions.https.HttpsError('invalid-argument', 'Confirmation de paiement manquante.');
    }
    if (!name || !address || !phone || !category) {
        throw new functions.https.HttpsError('invalid-argument', 'Veuillez remplir tous les champs obligatoires du magasin.');
    }
    if (!acceptTerms) {
        throw new functions.https.HttpsError('failed-precondition', 'Vous devez accepter les CGV et la facturation automatique.');
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new functions.https.HttpsError('invalid-argument', 'Coordonnées géographiques invalides. Vérifiez l’adresse saisie.');
    }

    const pricing = computeStorePricing(data);
    await assertStoreUnique(auth.uid, name, address);

    let subscription = null;
    try {
        const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
        if (setupIntent.status !== 'succeeded' || !setupIntent.payment_method) {
            throw new functions.https.HttpsError('failed-precondition', 'Le moyen de paiement n’a pas été validé.');
        }
        if (setupIntent.metadata?.firebase_uid !== auth.uid || setupIntent.customer !== customerId) {
            throw new functions.https.HttpsError('permission-denied', 'Session de paiement invalide pour cet utilisateur.');
        }

        const paymentMethodId = typeof setupIntent.payment_method === 'string'
            ? setupIntent.payment_method
            : setupIntent.payment_method.id;

        await stripe.customers.update(customerId, {
            name,
            email: auth.token?.email || data.email || undefined,
            invoice_settings: { default_payment_method: paymentMethodId },
        });

        const itemsToSubscribe = [{ price: METER_PRICE_ID }];
        if (pricing.enableGoldStore && GOLD_PRICE_ID && GOLD_PRICE_ID.startsWith('price_')) {
            itemsToSubscribe.push({ price: GOLD_PRICE_ID });
        }

        subscription = await stripe.subscriptions.create({
            customer: customerId,
            items: itemsToSubscribe,
            default_payment_method: paymentMethodId,
            metadata: {
                firebase_uid: auth.uid,
                store_name: name,
            },
        });

        const meterItem = subscription.items.data.find((item) => item.price.id === METER_PRICE_ID);
        const subscriptionItemId = meterItem ? meterItem.id : subscription.items.data[0].id;

        const storeRef = await admin.firestore().collection('stores').add({
            name,
            address,
            description,
            phone,
            category,
            coordinates: new admin.firestore.GeoPoint(lat, lng),
            latitude: lat,
            longitude: lng,
            loyalty_rules: loyaltyRules,

            is_cashback_enabled: pricing.enableCashback,
            cashback_rate: pricing.enableCashback ? pricing.cashbackRate / 100.0 : 0.0,
            is_visibility_boost_enabled: pricing.enableVisibilityBoost,
            lame_point_multiplier: pricing.multiplier,
            is_premium_ad_boost_enabled: pricing.enablePremiumAdBoost,
            is_gold_store_enabled: pricing.enableGoldStore,

            owner_id: auth.uid,
            stripe_customer_id: customerId,
            stripe_subscription_id: subscription.id,
            stripe_meter_id: subscriptionItemId,
            subscription_status: subscription.status || 'active',
            auto_billing_enabled: true,
            terms_accepted_at: admin.firestore.FieldValue.serverTimestamp(),
            current_month_debt: pricing.monthlyFixedCost,
            totalAmountSpentByUser: 0.0,
            totalCashbackGiven: 0.0,
            created_at: admin.firestore.FieldValue.serverTimestamp(),
        });

        return {
            storeId: storeRef.id,
            customerId,
            subscriptionId: subscription.id,
            subscriptionItemId,
        };
    } catch (error) {
        // Transaction compensatoire : annule l'abonnement Stripe si Firestore ou la suite échoue
        if (subscription && subscription.id) {
            try {
                await stripe.subscriptions.cancel(subscription.id);
                console.warn(`⚠️ Abonnement compensé (annulé) : ${subscription.id}`);
            } catch (cancelErr) {
                console.error(`❌ Échec annulation compensatoire ${subscription.id}:`, cancelErr.message);
            }
        }

        if (error instanceof functions.https.HttpsError) {
            throw error;
        }
        console.error('❌ ERREUR CRITIQUE STRIPE / FIRESTORE :', error.message);
        throw new functions.https.HttpsError('internal', 'Erreur lors de la création du magasin. Aucun prélèvement n’a été maintenu.');
    }
});

// ════════════════════════════════════════════════════════════════════════════
// 🔔 WEBHOOK STRIPE (Synchronisation paiements & abonnements)
// ════════════════════════════════════════════════════════════════════════════
exports.stripeWebhook = functions.https.onRequest(async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).send('Method Not Allowed');
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
        console.error('❌ STRIPE_WEBHOOK_SECRET manquant.');
        return res.status(500).send('Webhook non configuré.');
    }

    const sig = req.headers['stripe-signature'];
    let event;
    try {
        const stripe = getStripe();
        event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
    } catch (err) {
        console.error('❌ Signature webhook Stripe invalide:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        const obj = event.data.object;
        const subscriptionId = obj.subscription || obj.id;

        if (
            event.type === 'invoice.payment_succeeded' ||
            event.type === 'invoice.payment_failed' ||
            event.type === 'customer.subscription.deleted' ||
            event.type === 'customer.subscription.updated'
        ) {
            if (subscriptionId) {
                const snap = await admin.firestore()
                    .collection('stores')
                    .where('stripe_subscription_id', '==', subscriptionId)
                    .get();

                const newStatus =
                    event.type === 'invoice.payment_failed'
                        ? 'past_due'
                        : event.type === 'customer.subscription.deleted'
                            ? 'canceled'
                            : obj.status || 'active';

                const batch = admin.firestore().batch();
                snap.docs.forEach((docSnap) => {
                    batch.update(docSnap.ref, {
                        subscription_status: newStatus,
                        auto_billing_enabled: newStatus !== 'canceled',
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    });
                });
                if (!snap.empty) {
                    await batch.commit();
                }
            }
        }

        return res.json({ received: true });
    } catch (err) {
        console.error('❌ Erreur traitement webhook Stripe:', err.message);
        return res.status(500).send('Erreur interne webhook');
    }
});

// ════════════════════════════════════════════════════════════════════════════
// 💸 FONCTION 2 : DÉCLARATION DE COMMISSION (USAGE STRIPE)
// ════════════════════════════════════════════════════════════════════════════
exports.reportCommission = functions.https.onCall(async (dataOrRequest, context) => {
    getAuthContext(dataOrRequest, context);
    const stripe = getStripe();

    const data = dataOrRequest?.data || dataOrRequest || {};
    const subscriptionItemId = data.subscriptionItemId;
    const amountInCents = Number(data.amountInCents);

    if (!subscriptionItemId || !Number.isFinite(amountInCents) || amountInCents <= 0) {
        throw new functions.https.HttpsError('invalid-argument', 'Données invalides (subscriptionItemId ou amountInCents).');
    }

    try {
        const usageRecord = await stripe.subscriptionItems.createUsageRecord(
            subscriptionItemId,
            {
                quantity: Math.round(amountInCents),
                timestamp: Math.floor(Date.now() / 1000),
                action: 'increment',
            }
        );

        return { success: true, usageRecord };
    } catch (error) {
        console.error('❌ Erreur reportCommission :', error.message);
        throw new functions.https.HttpsError('internal', 'Erreur lors de la déclaration de commission.');
    }
});


// ════════════════════════════════════════════════════════════════════════════
// 🛡️ FONCTION 3 : SECURE OCR (DOCUMENT AI)
// ════════════════════════════════════════════════════════════════════════════
const { DocumentProcessorServiceClient } = require('@google-cloud/documentai').v1;

const PROJECT_ID = '1087731109113';
const PROCESSOR_ID = 'bf5524b33f20120c';
const LOCATION = 'eu';

exports.processReceiptOCR = functions.https.onCall(async (dataOrRequest, context) => {
    console.log("🛡️ [SECURE] processReceiptOCR appelée via Cloud Function");
    
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Utilisateur non authentifié');
    }

    const data = dataOrRequest.data || dataOrRequest;
    const imageBase64 = data.imageBase64;
    const mimeType = data.mimeType || 'image/jpeg';

    if (!imageBase64) {
        throw new functions.https.HttpsError('invalid-argument', 'Image base64 manquante');
    }

    try {
        console.log(`📸 Traitement de l'image OCR (${imageBase64.length} bytes)`);
        
        const client = new DocumentProcessorServiceClient({
            projectId: PROJECT_ID,
        });

        const name = client.processorPath(PROJECT_ID, LOCATION, PROCESSOR_ID);

        const request = {
            name: name,
            rawDocument: {
                content: Buffer.from(imageBase64, 'base64'),
                mimeType: mimeType,
            },
        };

        console.log(`🔐 Appel Document AI (Project: ${PROJECT_ID}, Processor: ${PROCESSOR_ID})`);
        const [result] = await client.processDocument(request);

        const document = result.document;
        const extractedText = document.text || '';

        console.log(`✅ OCR réussi: ${extractedText.length} caractères reconnus`);

        return {
            success: true,
            text: extractedText,
            confidence: document?.documentLayout?.blocks?.[0]?.confidence || 0.9,
        };

    } catch (error) {
        console.error("❌ Erreur Document AI:", error.message);
        throw new functions.https.HttpsError('internal', 'Erreur serveur OCR. Veuillez réessayer.');
    }
});