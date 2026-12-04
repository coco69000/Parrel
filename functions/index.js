const functions = require('firebase-functions');
const admin = require('firebase-admin');
const Stripe = require('stripe');

admin.initializeApp();

const METER_PRICE_ID = process.env.STRIPE_METER_PRICE_ID || 'price_1Sf3OjJmX9VkIHA6i6tCmgeT';
const GOLD_PRICE_ID = process.env.STRIPE_GOLD_PRICE_ID || 'price_1SgZkvJmX9VkIHA6tTa42iTY';
// Prix unitaire récurrent mensuel de 2,00 € (quantité 1 à 5 selon le multiplicateur 1.2 à 1.6)
const VISIBILITY_BOOST_UNIT_PRICE_ID = process.env.STRIPE_VISIBILITY_BOOST_UNIT_PRICE_ID || '';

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

function sanitizeLoyaltyRules(rawRules, enableCashback) {
    if (!enableCashback) return [];
    if (!Array.isArray(rawRules)) return [];
    if (rawRules.length > 10) {
        throw new functions.https.HttpsError('invalid-argument', 'Maximum 10 paliers de fidélité autorisés.');
    }

    return rawRules.map((rule) => {
        const type = rule?.type === 'spend' ? 'spend' : rule?.type === 'visit' ? 'visit' : null;
        const threshold = Number(rule?.threshold);
        const rewardPercent = Number(rule?.rewardPercent);
        if (!type || !Number.isFinite(threshold) || threshold <= 0 || threshold > 100000) {
            throw new functions.https.HttpsError('invalid-argument', 'Palier de fidélité invalide (objectif).');
        }
        if (!Number.isFinite(rewardPercent) || rewardPercent <= 0 || rewardPercent > 100) {
            throw new functions.https.HttpsError('invalid-argument', 'Palier de fidélité invalide (réduction entre 1% et 100%).');
        }
        return {
            type,
            threshold: Math.round(threshold * 100) / 100,
            rewardPercent: Math.round(rewardPercent * 100) / 100,
            minPurchaseAmount: type === 'visit' ? 5.0 : null,
        };
    });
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
    let visibilitySteps = 0;
    let fixedCost = 0.0;
    if (enableVisibilityBoost) {
        const parsedMultiplier = Number(payload.selectedMultiplier);
        if (!Number.isFinite(parsedMultiplier) || parsedMultiplier < 1.2 || parsedMultiplier > 1.6) {
            throw new functions.https.HttpsError('invalid-argument', 'Multiplicateur de visibilité invalide (1.2 à 1.6).');
        }
        multiplier = Math.round(parsedMultiplier * 10) / 10;
        visibilitySteps = Math.min(5, Math.max(1, Math.round((multiplier - 1.1) * 10)));
        fixedCost += visibilitySteps * 2.0;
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
        visibilitySteps,
        enablePremiumAdBoost,
        enableGoldStore,
        monthlyFixedCost: Math.round(fixedCost * 100) / 100,
        variableFeePer100,
    };
}

/**
 * Construit les lignes d'abonnement Stripe en mode "fail-closed" (impossible d'activer une option payante sans prix Stripe valide).
 */
function buildStripeSubscriptionItems(pricing) {
    if (!METER_PRICE_ID || !METER_PRICE_ID.startsWith('price_')) {
        throw new functions.https.HttpsError('failed-precondition', 'Tarif de commission Stripe non configuré côté serveur.');
    }

    const items = [{ price: METER_PRICE_ID }];

    if (pricing.enableGoldStore) {
        if (!GOLD_PRICE_ID || !GOLD_PRICE_ID.startsWith('price_')) {
            throw new functions.https.HttpsError('failed-precondition', 'Tarif Stripe pour l’option Or non configuré côté serveur.');
        }
        items.push({ price: GOLD_PRICE_ID, quantity: 1 });
    }

    if (pricing.enableVisibilityBoost) {
        if (!VISIBILITY_BOOST_UNIT_PRICE_ID || !VISIBILITY_BOOST_UNIT_PRICE_ID.startsWith('price_')) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                'Tarif Stripe pour le Boost Visibilité non configuré côté serveur (STRIPE_VISIBILITY_BOOST_UNIT_PRICE_ID).'
            );
        }
        items.push({ price: VISIBILITY_BOOST_UNIT_PRICE_ID, quantity: pricing.visibilitySteps });
    }

    return items;
}

async function assertStoreUnique(ownerId, name, address, excludeStoreId = null) {
    const existingSnap = await admin.firestore()
        .collection('stores')
        .where('owner_id', '==', ownerId)
        .get();

    const targetName = normalizeText(name);
    const targetAddress = normalizeText(address);

    const duplicate = existingSnap.docs.some((docSnap) => {
        if (excludeStoreId && docSnap.id === excludeStoreId) return false;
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

    if (!setupIntentId || !customerId) {
        throw new functions.https.HttpsError('invalid-argument', 'Confirmation de paiement manquante.');
    }
    if (!name || !address || !phone || !category) {
        throw new functions.https.HttpsError('invalid-argument', 'Veuillez remplir tous les champs obligatoires du magasin.');
    }
    if (name.length > 120 || address.length > 250 || phone.length > 30 || category.length > 80 || description.length > 1000) {
        throw new functions.https.HttpsError('invalid-argument', 'Un ou plusieurs champs dépassent la taille maximale autorisée.');
    }
    if (!acceptTerms) {
        throw new functions.https.HttpsError('failed-precondition', 'Vous devez accepter les CGV et la facturation automatique.');
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new functions.https.HttpsError('invalid-argument', 'Coordonnées géographiques invalides. Vérifiez l’adresse saisie.');
    }

    const pricing = computeStorePricing(data);
    const loyaltyRules = sanitizeLoyaltyRules(data.loyaltyRules, pricing.enableCashback);
    const itemsToSubscribe = buildStripeSubscriptionItems(pricing);

    await assertStoreUnique(auth.uid, name, address);

    // Protection anti-replay : verrou atomique sur le setupIntentId avant création Stripe
    const setupLockRef = admin.firestore().collection('used_setup_intents').doc(setupIntentId);
    try {
        await admin.firestore().runTransaction(async (tx) => {
            const existingLock = await tx.get(setupLockRef);
            if (existingLock.exists) {
                throw new functions.https.HttpsError('already-exists', 'Cette session de paiement a déjà été utilisée.');
            }
            tx.set(setupLockRef, {
                owner_id: auth.uid,
                status: 'processing',
                created_at: admin.firestore.FieldValue.serverTimestamp(),
            });
        });
    } catch (lockErr) {
        if (lockErr instanceof functions.https.HttpsError) {
            throw lockErr;
        }
        throw new functions.https.HttpsError('already-exists', 'Cette session de paiement est déjà en cours d’utilisation.');
    }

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

        // payment_behavior: 'error_if_incomplete' empêche la création d'un magasin si le 1er prélèvement échoue (ex: carte vide/refusée)
        subscription = await stripe.subscriptions.create(
            {
                customer: customerId,
                items: itemsToSubscribe,
                default_payment_method: paymentMethodId,
                payment_behavior: 'error_if_incomplete',
                metadata: {
                    firebase_uid: auth.uid,
                    store_name: name,
                },
            },
            { idempotencyKey: `create_shop_${setupIntentId}` }
        );

        if (subscription.status !== 'active' && subscription.status !== 'trialing') {
            throw new functions.https.HttpsError('failed-precondition', 'Le paiement initial n’a pas été confirmé par votre banque.');
        }

        const meterItem = subscription.items.data.find((item) => item.price.id === METER_PRICE_ID);
        if (!meterItem) {
            throw new functions.https.HttpsError('internal', 'Abonnement Stripe incomplet (compteur de commission manquant).');
        }
        const subscriptionItemId = meterItem.id;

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
            subscription_status: subscription.status,
            auto_billing_enabled: true,
            terms_accepted_at: admin.firestore.FieldValue.serverTimestamp(),
            current_month_debt: 0.0,
            monthly_fixed_cost: pricing.monthlyFixedCost,
            totalAmountSpentByUser: 0.0,
            totalCashbackGiven: 0.0,
            created_at: admin.firestore.FieldValue.serverTimestamp(),
        });

        await setupLockRef.update({
            status: 'completed',
            store_id: storeRef.id,
            subscription_id: subscription.id,
            completed_at: admin.firestore.FieldValue.serverTimestamp(),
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

        // Libérer le verrou uniquement si aucun abonnement actif n'a abouti
        try {
            await setupLockRef.delete();
        } catch (unlockErr) {
            console.error('❌ Échec libération verrou setupIntent:', unlockErr.message);
        }

        if (error instanceof functions.https.HttpsError) {
            throw error;
        }
        if (error?.type === 'StripeCardError') {
            throw new functions.https.HttpsError('failed-precondition', error.message || 'Carte refusée lors du prélèvement initial.');
        }
        console.error('❌ ERREUR CRITIQUE STRIPE / FIRESTORE :', error.message);
        throw new functions.https.HttpsError('internal', 'Erreur lors de la création du magasin. Aucun prélèvement n’a été maintenu.');
    }
});

// ════════════════════════════════════════════════════════════════════════════
// ✏️ FONCTION 1B : MODIFICATION SÉCURISÉE DU MAGASIN (Synchro Stripe + Firestore)
// ════════════════════════════════════════════════════════════════════════════
exports.updateStripeShop = functions.https.onCall(async (dataOrRequest, context) => {
    const auth = getAuthContext(dataOrRequest, context);
    const data = dataOrRequest?.data || dataOrRequest || {};
    const stripe = getStripe();

    const storeId = String(data.storeId || '').trim();
    const name = String(data.name || '').trim();
    const description = String(data.description || '').trim();
    const phone = String(data.phone || '').trim();

    if (!storeId || !name || !phone) {
        throw new functions.https.HttpsError('invalid-argument', 'Champs obligatoires manquants.');
    }
    if (name.length > 120 || phone.length > 30 || description.length > 1000) {
        throw new functions.https.HttpsError('invalid-argument', 'Un ou plusieurs champs dépassent la taille maximale autorisée.');
    }

    const storeRef = admin.firestore().collection('stores').doc(storeId);
    const storeSnap = await storeRef.get();
    if (!storeSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Magasin introuvable.');
    }

    const storeData = storeSnap.data();
    if (storeData.owner_id !== auth.uid) {
        throw new functions.https.HttpsError('permission-denied', 'Vous n’êtes pas propriétaire de ce magasin.');
    }
    if (!storeData.stripe_subscription_id) {
        throw new functions.https.HttpsError('failed-precondition', 'Aucun abonnement Stripe actif lié à ce magasin.');
    }

    const pricing = computeStorePricing(data);
    const loyaltyRules = sanitizeLoyaltyRules(data.loyaltyRules, pricing.enableCashback);
    // Valide que les prix Stripe nécessaires sont bien configurés côté serveur (fail-closed)
    buildStripeSubscriptionItems(pricing);

    await assertStoreUnique(auth.uid, name, storeData.address || '', storeId);

    try {
        const subscription = await stripe.subscriptions.retrieve(storeData.stripe_subscription_id);
        if (!['active', 'trialing'].includes(subscription.status)) {
            throw new functions.https.HttpsError('failed-precondition', 'Votre abonnement Stripe doit être actif pour modifier les options.');
        }

        const existingGoldItem = subscription.items.data.find((i) => i.price.id === GOLD_PRICE_ID);
        const existingBoostItem = VISIBILITY_BOOST_UNIT_PRICE_ID
            ? subscription.items.data.find((i) => i.price.id === VISIBILITY_BOOST_UNIT_PRICE_ID)
            : null;

        const updateItems = [];

        // Synchro Option Or (5€/mois)
        if (pricing.enableGoldStore && !existingGoldItem) {
            updateItems.push({ price: GOLD_PRICE_ID, quantity: 1 });
        } else if (!pricing.enableGoldStore && existingGoldItem) {
            updateItems.push({ id: existingGoldItem.id, deleted: true });
        }

        // Synchro Boost Visibilité (2€ x palier / mois)
        if (pricing.enableVisibilityBoost) {
            if (existingBoostItem) {
                if (existingBoostItem.quantity !== pricing.visibilitySteps) {
                    updateItems.push({ id: existingBoostItem.id, quantity: pricing.visibilitySteps });
                }
            } else {
                updateItems.push({ price: VISIBILITY_BOOST_UNIT_PRICE_ID, quantity: pricing.visibilitySteps });
            }
        } else if (existingBoostItem) {
            updateItems.push({ id: existingBoostItem.id, deleted: true });
        }

        if (updateItems.length > 0) {
            await stripe.subscriptions.update(subscription.id, {
                items: updateItems,
                proration_behavior: 'always_invoice',
                payment_behavior: 'error_if_incomplete',
            });
        }

        await storeRef.update({
            name,
            description,
            phone,
            is_cashback_enabled: pricing.enableCashback,
            cashback_rate: pricing.enableCashback ? pricing.cashbackRate / 100.0 : 0.0,
            is_visibility_boost_enabled: pricing.enableVisibilityBoost,
            lame_point_multiplier: pricing.multiplier,
            is_premium_ad_boost_enabled: pricing.enablePremiumAdBoost,
            is_gold_store_enabled: pricing.enableGoldStore,
            loyalty_rules: loyaltyRules,
            monthly_fixed_cost: pricing.monthlyFixedCost,
            updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });

        return { success: true, monthlyFixedCost: pricing.monthlyFixedCost };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) {
            throw error;
        }
        if (error?.type === 'StripeCardError') {
            throw new functions.https.HttpsError('failed-precondition', error.message || 'Paiement refusé pour la mise à niveau des options.');
        }
        console.error('❌ Erreur updateStripeShop:', error.message);
        throw new functions.https.HttpsError('internal', 'Impossible de mettre à jour le magasin et l’abonnement Stripe.');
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
        const subscriptionId =
            event.type.startsWith('invoice.') ? obj.subscription : obj.id;

        if (
            subscriptionId &&
            (
                event.type === 'invoice.payment_succeeded' ||
                event.type === 'invoice.payment_failed' ||
                event.type === 'customer.subscription.deleted' ||
                event.type === 'customer.subscription.updated'
            )
        ) {
            const snap = await admin.firestore()
                .collection('stores')
                .where('stripe_subscription_id', '==', subscriptionId)
                .get();

            if (!snap.empty) {
                const batch = admin.firestore().batch();
                snap.docs.forEach((docSnap) => {
                    if (event.type === 'invoice.payment_succeeded') {
                        batch.update(docSnap.ref, {
                            subscription_status: 'active',
                            auto_billing_enabled: true,
                            current_month_debt: 0.0,
                            last_payment_date: admin.firestore.FieldValue.serverTimestamp(),
                            updated_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    } else if (event.type === 'invoice.payment_failed') {
                        batch.update(docSnap.ref, {
                            subscription_status: 'past_due',
                            auto_billing_enabled: false,
                            updated_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    } else if (event.type === 'customer.subscription.deleted') {
                        batch.update(docSnap.ref, {
                            subscription_status: 'canceled',
                            auto_billing_enabled: false,
                            is_gold_store_enabled: false,
                            is_visibility_boost_enabled: false,
                            lame_point_multiplier: 1.0,
                            updated_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    } else if (event.type === 'customer.subscription.updated') {
                        const subStatus = obj.status || 'incomplete';
                        const isActive = subStatus === 'active' || subStatus === 'trialing';
                        batch.update(docSnap.ref, {
                            subscription_status: subStatus,
                            auto_billing_enabled: isActive,
                            updated_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    }
                });
                await batch.commit();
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
    const auth = getAuthContext(dataOrRequest, context);
    const stripe = getStripe();

    const data = dataOrRequest?.data || dataOrRequest || {};
    const subscriptionItemId = String(data.subscriptionItemId || '').trim();
    const amountInCents = Number(data.amountInCents);

    if (!subscriptionItemId || !Number.isFinite(amountInCents) || amountInCents <= 0 || amountInCents > 1000000) {
        throw new functions.https.HttpsError('invalid-argument', 'Données invalides (subscriptionItemId ou amountInCents).');
    }

    // Contrôle d'autorisation : seul un admin ou le propriétaire légitime du magasin lié à ce compteur peut déclarer
    const isAdmin = auth.token?.admin === true;
    if (!isAdmin) {
        const storeSnap = await admin.firestore()
            .collection('stores')
            .where('stripe_meter_id', '==', subscriptionItemId)
            .where('owner_id', '==', auth.uid)
            .limit(1)
            .get();

        if (storeSnap.empty) {
            throw new functions.https.HttpsError('permission-denied', 'Accès refusé pour ce compteur de facturation.');
        }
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
