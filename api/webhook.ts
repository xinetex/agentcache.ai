import Stripe from 'stripe';
import crypto from 'crypto';

export const config = {
    runtime: 'nodejs', // Stripe SDK requires Node.js runtime, not Edge
};

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';

function json(data: any, status: number = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
        },
    });
}

const getEnv = () => ({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

async function redis(command: string, ...args: string[]): Promise<any> {
    const { url, token } = getEnv();
    if (!url || !token) throw new Error('Upstash not configured');
    const path = `${command}/${args.map(encodeURIComponent).join('/')}`;
    const res = await fetch(`${url}/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Upstash ${res.status}`);
    const data = await res.json();
    return data.result;
}

/**
 * Stripe Webhook Handler
 */
async function handler(req: Request): Promise<Response> {
    const stripe = new Stripe(STRIPE_SECRET_KEY);

    const sig = req.headers.get('stripe-signature');
    const body = await req.text();

    let event: Stripe.Event;

    try {
        if (!sig || !STRIPE_WEBHOOK_SECRET) throw new Error('Missing signature or secret');
        event = stripe.webhooks.constructEvent(body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (err: any) {
        console.error('Webhook signature verification failed');
        return json({ error: 'Webhook signature verification failed' }, 400);
    }

    try {
        switch (event.type) {
            case 'checkout.session.completed':
                await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session, stripe);
                break;

            case 'customer.subscription.updated':
                await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, stripe);
                break;

            case 'customer.subscription.deleted':
                await handleSubscriptionDeleted(event.data.object as Stripe.Subscription, stripe);
                break;

            case 'invoice.payment_succeeded':
                console.log('Payment succeeded:', (event.data.object as any).id);
                break;

            case 'invoice.payment_failed':
                await handlePaymentFailed(event.data.object as Stripe.Invoice, stripe);
                break;

            default:
                console.log(`Unhandled event type: ${event.type}`);
        }

        return json({ received: true });
    } catch (error: any) {
        console.error('Webhook handler error:', error?.name || 'UnknownError');
        return json({ error: 'Webhook handler failed' }, 500);
    }
}

/**
 * Handle successful checkout
 */
async function handleCheckoutCompleted(session: Stripe.Checkout.Session, stripe: Stripe) {
    console.log('Checkout completed:', session.id);

    // Handle AgentCache Shared Fetch prepaid credit packs (one-time payment mode)
    if (session.metadata?.type === 'fetch_credit_pack') {
        const keyHash = session.metadata.keyHash || '';
        const credits = Number.parseInt(session.metadata.credits || '0', 10) || 0;
        if (keyHash && credits > 0) {
            const fulfilledKey = `fetch_checkout:fulfilled:${session.id}`;
            const already = await redis('exists', fulfilledKey);
            if (!already) {
                await redis('setex', fulfilledKey, String(60 * 60 * 24 * 30), '1');
                const currentRaw = await redis('get', `fetch_credits:${keyHash}`);
                const current = Number.parseInt(String(currentRaw || '0'), 10) || 0;
                await redis('set', `fetch_credits:${keyHash}`, String(current + credits));
                console.log(`[Stripe Webhook] Fulfilled ${credits} fetch credits for ${keyHash.slice(0, 12)}`);
            }
        }
        return;
    }

    const customerEmail = session.customer_email;
    const customerId = session.customer as string;

    if (!customerEmail || !customerId) return;

    // Generate API key
    const apiKey = 'ac_live_' + generateSecureToken(32);

    // Get subscription details
    const subscriptionId = session.subscription as string;
    let subscription: any;
    let priceId = '';

    if (subscriptionId.startsWith('sub_test_')) {
        // Mock for testing
        subscription = { items: { data: [{ price: { id: 'price_test_starter', unit_amount: 0 } }] } };
        priceId = 'price_test_starter';
    } else {
        subscription = await stripe.subscriptions.retrieve(subscriptionId);
        priceId = subscription.items.data[0].price.id;
    }

    // Determine plan tier
    let plan = 'starter';
    if (priceId.includes('pro') || subscription.items.data[0].price.unit_amount === 9900) {
        plan = 'pro';
    } else if (priceId.includes('business') || subscription.items.data[0].price.unit_amount === 29900) {
        plan = 'business';
    }

    // Store in Upstash Redis
    const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
    const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (UPSTASH_URL && UPSTASH_TOKEN) {
        try {
            // 1. Store API key hash -> email mapping
            const enc = new TextEncoder();
            const hashBuffer = await crypto.subtle.digest('SHA-256', enc.encode(apiKey));
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            const hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('').substring(0, 16);

            const keyWrite = await fetch(`${UPSTASH_URL}/hset/key:${hash}/email`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
                body: JSON.stringify(customerEmail)
            });
            if (!keyWrite.ok) throw new Error(`Upstash ${keyWrite.status}`);

            // 2. Store Usage/Quota info
            const quotas: Record<string, number> = { starter: 25000, pro: 150000, business: 500000 };
            const quotaWrite = await fetch(`${UPSTASH_URL}/set/usage:${hash}/monthlyQuota`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
                body: JSON.stringify(quotas[plan] || 1000)
            });
            if (!quotaWrite.ok) throw new Error(`Upstash ${quotaWrite.status}`);

            // 3. Store Customer Metadata
            const customerWrite = await fetch(`${UPSTASH_URL}/hset/customer:${customerId}`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
                body: JSON.stringify([
                    'email', customerEmail,
                    'apiKeyHash', hash,
                    'plan', plan,
                    'subscriptionId', subscriptionId,
                    'status', 'active',
                    'createdAt', Date.now()
                ])
            });
            if (!customerWrite.ok) throw new Error(`Upstash ${customerWrite.status}`);

            console.log('Subscription credentials persisted');
        } catch (err: any) {
            console.error('Subscription persistence failed:', err?.name || 'UnknownError');
            throw new Error('Subscription persistence failed');
        }
    } else {
        console.error('Subscription persistence unavailable: storage is not configured');
        throw new Error('Subscription persistence unavailable');
    }

    console.log('New subscription:', {
        plan: plan,
        customerId: customerId,
        subscriptionId: subscriptionId,
        keySuffix: apiKey.slice(-6),
    });

    await sendWelcomeEmail(customerEmail, apiKey, plan);

    if (!customerId.startsWith('cus_test_')) {
        await stripe.customers.update(customerId, {
            metadata: {
                api_key: '',
                plan: plan
            }
        });
    } else {
        console.log('[TEST] Skipped Stripe Customer Update for:', customerId);
    }
}

/**
 * Handle subscription updates
 */
async function handleSubscriptionUpdated(subscription: Stripe.Subscription, stripe: Stripe) {
    console.log('Subscription updated:', subscription.id);

    const customerId = subscription.customer as string;
    const customer = await stripe.customers.retrieve(customerId) as any; // Cast to any to avoid strict type checks on deleted property

    if (customer.deleted) return;

    const priceId = subscription.items.data[0].price.id;
    let newPlan = 'starter';
    if (priceId.includes('pro') || subscription.items.data[0].price.unit_amount === 9900) {
        newPlan = 'pro';
    } else if (priceId.includes('business') || subscription.items.data[0].price.unit_amount === 29900) {
        newPlan = 'business';
    }

    // We need to find the user's hash to update the plan. 
    // We can look it up from Redis using the customerId if we stored it (we did in handleCheckoutCompleted: customer:{customerId}).

    const apiKeyHash = await redis('HGET', `customer:${customerId}`, 'apiKeyHash');

    if (apiKeyHash) {
        // Update quota based on new plan
        const quotas: Record<string, number> = { starter: 25000, pro: 150000, business: 500000 };
        await redis('SET', `usage:${apiKeyHash}:monthlyQuota`, (quotas[newPlan] || 1000).toString());

        // Update plan in customer record
        await redis('HSET', `customer:${customerId}`, 'plan', newPlan);
    }

    console.log('Plan updated for:', customer.email, 'to:', newPlan);

    await stripe.customers.update(customerId, {
        metadata: {
            ...customer.metadata,
            api_key: '',
            plan: newPlan
        }
    });
}

/**
 * Handle subscription cancellation
 */
async function handleSubscriptionDeleted(subscription: Stripe.Subscription, stripe: Stripe) {
    console.log('Subscription deleted:', subscription.id);

    const customerId = subscription.customer as string;
    const customer = await stripe.customers.retrieve(customerId) as any;

    if (customer.deleted) return;

    const apiKeyHash = await redis('HGET', `customer:${customerId}`, 'apiKeyHash');

    if (apiKeyHash) {
        // Deactivate by deleting the key mapping
        await redis('DEL', `key:${apiKeyHash}`);
        await redis('HSET', `customer:${customerId}`, 'status', 'cancelled');
        console.log('Deactivated API key for:', customer.email);
    }

    await sendCancellationEmail(customer.email || '');
}

/**
 * Handle failed payments
 */
async function handlePaymentFailed(invoice: Stripe.Invoice, stripe: Stripe) {
    console.log('Payment failed:', invoice.id);

    const customerId = invoice.customer as string;
    const customer = await stripe.customers.retrieve(customerId) as any;

    if (customer.deleted) return;

    await sendPaymentFailedEmail(customer.email || '', invoice.amount_due / 100);
}

function generateSecureToken(length: number): string {
    return crypto.randomBytes(length).toString('hex').substring(0, length);
}

async function sendWelcomeEmail(email: string, apiKey: string, plan: string) {
    const resendKey = process.env.RESEND_API_KEY;
    const sendgridKey = process.env.SENDGRID_API_KEY || process.env.SENDGRID_API;
    const fromEmail = process.env.MAIL_FROM_EMAIL || 'support@agentcache.ai';
    const fromName = process.env.MAIL_FROM_NAME || 'AgentCache.ai';
    const subject = 'Your AgentCache.ai API key';
    const html = `<h2>Welcome to AgentCache.ai</h2><p>Your ${plan} API key (store it securely):</p><pre>${apiKey}</pre><p>Docs: https://agentcache.ai/docs.html</p>`;
    const text = `Your AgentCache.ai ${plan} API key: ${apiKey}\nDocs: https://agentcache.ai/docs.html`;
    if (resendKey) {
        const response = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ from: `${fromName} <${fromEmail}>`, to: email, subject, html, text }),
        });
        if (!response.ok) throw new Error('Welcome email delivery failed');
        return;
    }
    if (sendgridKey) {
        const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
            method: 'POST',
            headers: { Authorization: `Bearer ${sendgridKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ personalizations: [{ to: [{ email }] }], from: { email: fromEmail, name: fromName }, subject, content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }] }),
        });
        if (!response.ok) throw new Error('Welcome email delivery failed');
        return;
    }
    console.error('Welcome email delivery unavailable: email provider is not configured');
    throw new Error('Welcome email delivery unavailable');
}

async function sendCancellationEmail(email: string) {
    console.log(`[EMAIL] Cancellation email to ${email}`);
    const emailLog = {
        to: email,
        subject: 'Subscription Cancelled',
        body: 'Your subscription has been cancelled.',
        timestamp: new Date().toISOString()
    };
    await redis('LPUSH', 'logs:emails', JSON.stringify(emailLog));
}

async function sendPaymentFailedEmail(email: string, amount: number) {
    console.log(`[EMAIL] Payment failed email to ${email}`);
    const emailLog = {
        to: email,
        subject: 'Payment Failed',
        body: `Payment of $${amount} failed.`,
        timestamp: new Date().toISOString()
    };
    await redis('LPUSH', 'logs:emails', JSON.stringify(emailLog));
}

export { handler as GET, handler as POST };
