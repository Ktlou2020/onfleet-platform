'use strict';

// Which product this deployment is.
//
// One codebase, one image, two products: OnFleet Africa runs its own fleet on
// it, and Pillion sells it to other fleets. They differ in name and mark, not
// in behaviour, so the difference is a runtime variable rather than a second
// build. `BRAND` is an ordinary Railway service variable and each environment
// sets its own.
//
// OnFleet is the default, and the default is not merely a fallback: when
// `BRAND` is unset or names something we do not have, nothing about the
// response changes at all — the brand-asset routes below are never even
// registered. A deployment has to ask to be rebranded. That is what keeps a
// typo in a variable from quietly re-skinning the live platform.
//
// This covers the mark, the tab, the home-screen icon and the share preview.
// It does not cover the several hundred places the words "OnFleet Africa"
// appear in emails, contracts, SMS and legal pages — those are copy, some of
// it naming a real legal entity, and they need writing rather than switching.

// Who the company running a deployment actually is.
//
// Until now the brand was purely cosmetic — a name, a logo, a colour — and
// nothing about routing or permission depended on it. That held while both
// products were the same shape. They are not:
//
//   'fleet'       the company running this deployment owns the motorcycles and
//                 rents them out. Its admin portal is the whole business:
//                 applications, agreements, bikes, riders, money, workshop.
//                 That is OnFleet.
//
//   'telematics'  the company running this deployment owns no motorcycles. It
//                 sells the platform to companies that do. Its admin portal is
//                 about the tenants, the devices in their bikes, and what they
//                 are billed — and the operating detail of any one fleet
//                 belongs to that fleet, not on this console. That is Pillion.
//
// This drives which console the admin portal shows. It is deliberately a
// property of the brand rather than a separate env var, because it is not an
// independent choice: a deployment calling itself Pillion and showing OnFleet's
// console is not a configuration anybody wants.
const CONSOLES = { FLEET: 'fleet', TELEMATICS: 'telematics' };

const BRANDS = {
  onfleet: {
    key: 'onfleet',
    adminConsole: CONSOLES.FLEET,
    name: 'OnFleet',
    fullName: 'OnFleet Africa',
    themeColor: '#1E88D1',
    domain: 'portal.onfleet.africa',
    portalUrl: 'https://portal.onfleet.africa',
    // The words the emails sign off with. Kept beside the name so a brand is
    // one object rather than a name here and a sign-off three files away.
    // Who the emails come from. A brand that is not OnFleet must not fall back
    // to an onfleet.africa address, which is what every notification did
    // before this existed — the sender is part of the brand, not a default.
    email: { from: 'no-reply@onfleet.africa', name: 'OnFleet Africa' },
    emailAccent: '#93c5fd',
    emailHeaderBg: '#1E3A5F',
    emailKicker: 'Fleet Management',
    // A blue mark on white: it disappears into the navy, so this brand gets a
    // white header band with an accent rule beneath it instead.
    emailLogoBackground: 'light',
    // logo.png is a 500x500 square whose wordmark is only 303x76 of it — 15%
    // of the height — so setting a header height of 40 rendered the lettering
    // about six pixels tall. This is the same mark trimmed to its ink, which
    // is what a header needs and what a favicon does not, hence a separate
    // file rather than a change to logo.png.
    emailLogo: '/brand/onfleet-logo-email.png',
    emailLogoHeight: 40,
    // The company that lets bikes out under its own name, for agreements on
    // bikes that belong to no fleet operator — which on this deployment means
    // OnFleet Africa's own fleet. It is deliberately not the same thing as the
    // brand: the brand is whose software this is, and this is whose motorcycle
    // it is. Only a company that actually owns bikes has one.
    // The registered company, not the brand: the brand is OnFleet Africa, the
    // company is Onfleet (Pty) Ltd, and a lease has to name the latter. A
    // contract carrying a trading name and no registration number gives a
    // rider nothing to identify the other party by.
    legalEntity: {
      name: 'Onfleet (Pty) Ltd',
      registration: '2020/101046/07',
      address: '63 Peter Place, Bryanston, 2191',
      phone: '081 539 5612',
      signatory: 'Onfleet Authorised Representative',
    },
    // The logo route is left alone for OnFleet, so this is the file the
    // frontend already ships and already asks for.
    logo: '/logo.png',
    // The picture a link to this brand unfurls with, in a chat or a timeline.
    // The wordmark is the right thing here: it is wide, it is read once, and
    // it is never cropped to a circle. That is exactly what makes it the wrong
    // thing for `appIcons` below.
    icon: '/logo.png',
    // What the brand installs as, built by frontend/scripts/make-icons.sh.
    // Separate from `icon` because a home-screen icon is a different object
    // from a share picture: square, legible at 192px, and on Android cropped
    // to whatever shape the launcher likes. `maskable512` bleeds to every edge
    // so that crop has something to take; `any512` keeps the corners we drew.
    appIcons: {
      any192: '/icon-192.png',
      any512: '/icon-512.png',
      maskable512: '/icon-maskable-512.png',
      appleTouch: '/apple-touch-icon.png',
    },
    title: 'OnFleet Africa — Rent to Own. Ride. Earn. Own.',
    description: 'OnFleet Africa — Rent-to-own delivery bikes for South African riders. No deposit. Free monthly servicing. Own in 18 months.',
    fleetTitle: 'OnFleet Africa Fleet Owner Platform — Launch and manage your fleet',
    fleetDescription: 'The OnFleet fleet-owner platform is live. Create a company account, manage bikes and agreements, capture payments, and run daily fleet operations from one workspace.',
    manifest: {
      name: 'OnFleet Africa',
      short_name: 'OnFleet',
      description: 'OnFleet Africa rent-to-own rider and admin workspace.',
    },
  },

  pillion: {
    key: 'pillion',
    adminConsole: CONSOLES.TELEMATICS,
    name: 'Pillion',
    fullName: 'Pillion',
    themeColor: '#0C4A5A',
    domain: 'portal.pillion.co.za',
    portalUrl: 'https://portal.pillion.co.za',
    // Pillion's marketing lives on its own domain, so a signed-out visitor
    // who lands on the app's front door is sent there rather than shown
    // OnFleet's rider pitch, which is for a different product entirely.
    marketingUrl: 'https://pillion.co.za',
    // Pillion owns no motorcycles and lets none out, so it can never be the
    // lessor on an agreement. Every bike here belongs to the operator who put
    // it on the platform, and the agreement has to say so. Left absent on
    // purpose: a contract with a blank lessor is a bug somebody fixes, and a
    // contract naming the wrong company is one nobody notices.
    legalEntity: null,
    email: { from: 'support@pillion.co.za', name: 'Pillion' },
    emailAccent: '#9BDCEE',
    emailHeaderBg: '#0C4A5A',
    emailKicker: 'Fleet Management',
    // The wordmark is a cream fill with an amber dot, drawn to sit on
    // something dark. On a white header it would be invisible rather than
    // merely wrong, which is why this is a per-brand decision and not a
    // layout choice.
    emailLogoBackground: 'dark',
    emailLogoHeight: 30,
    // Served by the brand routes out of frontend/public/brand, which Vite
    // copies into dist, so no Dockerfile or build change is involved.
    logo: '/brand/pillion-logo.png',
    icon: '/brand/pillion-icon-512.png',
    appIcons: {
      any192: '/brand/pillion-icon-192.png',
      any512: '/brand/pillion-icon-512.png',
      // The drawn tile has rounded corners with nothing behind them, which a
      // circular crop turns into four nicks out of the rim. This is the same
      // tile with its own colour behind the corners.
      maskable512: '/brand/pillion-icon-maskable-512.png',
      appleTouch: '/brand/pillion-icon-180.png',
    },
    title: 'Pillion — Fleet management for two-wheeler operators',
    description: 'Where every bike is, what every rider owes, and what the workshop did to it. Tracking, agreements and the workshop in one system, built in South Africa.',
    fleetTitle: 'Pillion — Fleet management for two-wheeler operators',
    fleetDescription: 'Live tracking, no-go zones and immobilisation, rider agreements and weekly collections, job cards and service schedules — one system, priced per bike.',
    manifest: {
      name: 'Pillion',
      short_name: 'Pillion',
      description: 'Pillion — fleet management for two-wheeler operators.',
    },
  },
};

const requested = String(process.env.BRAND || '').trim().toLowerCase();
const brand = BRANDS[requested] || BRANDS.onfleet;

// True when this deployment is running as plain OnFleet, which is every
// deployment that has not deliberately asked for something else.
const isDefault = brand.key === 'onfleet';

if (requested && !BRANDS[requested]) {
  // Worth saying out loud: somebody meant to rebrand this deployment and it
  // is serving OnFleet instead.
  console.warn(`[brand] BRAND="${requested}" is not a brand we have — serving ${brand.fullName}`);
}

/** The manifest a brand serves, built from its own values. */
function manifestFor(b = brand) {
  return {
    ...b.manifest,
    start_url: '/',
    display: 'standalone',
    background_color: '#000000',
    theme_color: b.themeColor,
    // Declared the way the platforms actually read them.
    //
    // These used to be two entries, both pointing at the brand's one picture,
    // both labelled "any maskable". For OnFleet that picture was the wordmark,
    // a 500px-wide file announced as 192 and as 512 — neither size true, and
    // the mark itself a thin strip in an otherwise empty square. Declaring it
    // maskable then promised Android it could crop the thing to a circle,
    // which left almost nothing.
    //
    // So: real files at the sizes they claim, and `maskable` kept apart from
    // `any` rather than asserted of the same file. An icon that is only `any`
    // is never cropped; one that is only `maskable` is never shown uncropped.
    icons: [
      { src: b.appIcons.any192, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: b.appIcons.any512, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: b.appIcons.maskable512, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

/**
 * What the frontend is allowed to know about the brand.
 *
 * Inlined into the page rather than fetched, so the first paint already has
 * the right name — a logo that is correct and a sentence beside it that says
 * OnFleet for one frame is worse than either.
 */
function publicBrand(b = brand) {
  return {
    key: b.key, name: b.name, fullName: b.fullName,
    portalUrl: b.portalUrl, domain: b.domain,
    // Which admin console to draw. The frontend decides this on first paint,
    // so it cannot be fetched.
    adminConsole: b.adminConsole || CONSOLES.FLEET,
    // MARKETING_URL wins, and an explicit empty value turns the redirect off
    // — which is what you want if the marketing domain is not live yet.
    marketingUrl: process.env.MARKETING_URL !== undefined
      ? (process.env.MARKETING_URL.trim() || null)
      : (b.marketingUrl || null),
  };
}

/**
 * The script tag that carries it. Empty for OnFleet, because the default
 * deployment's HTML is not touched at all and the frontend already falls back
 * to these values when the global is absent.
 */
function brandScriptTag() {
  if (isDefault) return '';
  return `<script>window.__BRAND__=${JSON.stringify(publicBrand())
    .replace(/</g, '\\u003c')};</script>`;
}

module.exports = { brand, isDefault, BRANDS, CONSOLES, manifestFor, publicBrand, brandScriptTag };
