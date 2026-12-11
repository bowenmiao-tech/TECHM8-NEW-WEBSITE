import { readFile, writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { formatCom1Details } from './com1-product-content.mjs';
import { com1ProductSeo } from './com1-product-seo.mjs';
import { buildAssets } from "./build-assets.mjs";
import { buildCriticalCss } from "./build-critical-css.mjs";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import vm from "node:vm";

const ROOT = resolve(import.meta.dirname, "..");
const SITE_URL = "https://www.techm8australia.com";
const CATALOG_CURRENCY = "AUD";
const PRODUCTS_DIR = join(ROOT, "products");
const PRODUCT_MANIFEST = join(PRODUCTS_DIR, ".generated-manifest.json");
const PRODUCT_QUALITY_REPORT = join(PRODUCTS_DIR, ".quality-report.json");
const PRODUCT_SITEMAP = join(ROOT, "sitemap-products.xml");
const PUBLIC_PRODUCT_SITEMAP = join(ROOT, "public", "sitemap-products.xml");
const SITEMAP_INDEX = join(ROOT, "sitemap.xml");
const PUBLIC_SITEMAP_INDEX = join(ROOT, "public", "sitemap.xml");
const PAGE_SITEMAP = join(ROOT, "sitemap-pages.xml");
const PUBLIC_PAGE_SITEMAP = join(ROOT, "public", "sitemap-pages.xml");
const MERCHANT_FEED = join(ROOT, "merchant-products.xml");
const SHOP_PAGE = join(ROOT, "shop.html");
const SLUG_REDIRECT_TABLE = join(ROOT, "scripts", "product-slug-redirects.json");
const CATEGORY_DIR = join(ROOT, "category");
const CATEGORY_SITEMAP = join(ROOT, "sitemap-categories.xml");
const PUBLIC_CATEGORY_SITEMAP = join(ROOT, "public", "sitemap-categories.xml");
const LLMS_TXT = join(ROOT, "llms.txt");
const PUBLIC_LLMS_TXT = join(ROOT, "public", "llms.txt");
const PUBLIC_MERCHANT_FEED = join(ROOT, "public", "merchant-products.xml");
const BUSINESS_FILES = [
  "business-services.html",
  "business-services/ndis-technology-support.html",
  "business-services/on-site-tech-services.html",
  "business-services/business-it-device-support.html",
];
const GENERIC_REPAIR_FILES = [
  "repair-services/computers/all-in-one.html",
  "repair-services/computers/laptop.html",
  "repair-services/computers/pc-tower.html",
  "repair-services/computers/small-pc.html",
  "repair-services/phones/google.html",
  "repair-services/phones/huawei.html",
  "repair-services/phones/oneplus.html",
  "repair-services/phones/oppo.html",
  "repair-services/phones/others.html",
  "repair-services/phones/xiaomi.html",
  "repair-services/tablets/other.html",
  "repair-services/tablets/samsung.html",
];
const LEGACY_PRODUCT_DIRS = [
  join(ROOT, "product-page"),
  join(ROOT, "public", "product-page"),
];
const CONTENT_REVIEW_DATE = "2026-08-01";
const RETIRED_LEGACY_PRODUCT_SLUGS = [
  "samsung-full-cover-nano-glass-matte-anti-screen-protector-tm8-sp05",
  "meetion-wireless-mouse-black-r560",
  "three-in-one-cable-knitted-denim-with-blue-light-1m",
  "wireless-chocolate-keyboard-wk841",
  "airpods-silicone-cases",
];

const escapeHtml = (value = "") =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const stripHtml = (value = "") =>
  String(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();

function looksLikeCloneProduct(product) {
  const slug = String(product?.slug || "").trim();
  const sku = String(product?.sku || "").trim();
  const name = String(product?.name || "").trim();
  return (
    /(?:^|-)copy(?:-of)?(?:-|$)|(?:^|-)copy$/i.test(slug) ||
    /-COPY(?:-\d+)?$/i.test(sku) ||
    /\s+\(copy\)$/i.test(name)
  );
}

const truncate = (value, maxLength) => {
  const text = stripHtml(value);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
};

const TEMPLATE_CONTENT_PATTERNS = [
  /this is the name of your product/i,
  /the description of your product/i,
  /stock-keeping unit \(sku\) is a scannable barcode/i,
  /this column indicates the current condition/i,
  /this is your universal product code/i,
  /(?:^|[^a-z0-9])(?:[a-z][a-z0-9_ ]*\+)?[a-z]{1,3}\d+:[a-z]{1,3}\d+(?:[^a-z0-9]|$)/i,
];

function getProductDescription(product) {
  return stripHtml(
    product.description ||
      product.short_description ||
      product.seo_description ||
      "",
  );
}

function assessProductQuality(product) {
  const blockers = [];
  const warnings = [];
  const description = getProductDescription(product);
  const sourceText = [
    product.name,
    product.sku,
    product.slug,
    product.description,
    product.short_description,
    product.seo_description,
    product.condition_label,
    product.upc,
  ]
    .filter(Boolean)
    .join(" ");

  if (product.is_visible === false) {
    blockers.push("hidden-product");
  }
  if (TEMPLATE_CONTENT_PATTERNS.some((pattern) => pattern.test(sourceText))) {
    blockers.push("template-placeholder-content");
  }
  if (description.length < 40) {
    blockers.push("description-under-40-characters");
  } else if (description.length < 90) {
    warnings.push("description-under-90-characters");
  }
  if (product.retail_price == null || !Number.isFinite(Number(product.retail_price)) || Number(product.retail_price) < 0) {
    blockers.push("missing-valid-price");
  }
  if (!product.display_image) {
    blockers.push("missing-product-image");
  }
  if (!String(product.brand || "").trim()) {
    warnings.push("missing-brand");
  }
  if (!String(product.sku || "").trim()) {
    warnings.push("missing-sku");
  }
  if (/(?:^|-)copy(?:-of)?(?:-|$)|(?:^|-)copy$/i.test(product.slug)) {
    warnings.push("copy-style-slug-review-needed");
  }

  const score = Math.max(0, 100 - blockers.length * 35 - warnings.length * 8);
  return {
    indexable: blockers.length === 0,
    score,
    blockers,
    warnings,
  };
}

function getSchemaCondition(conditionLabel) {
  const label = String(conditionLabel || "").toLowerCase();
  if (label.includes("refurb")) return "https://schema.org/RefurbishedCondition";
  if (label.includes("used") || label.includes("pre-owned")) {
    return "https://schema.org/UsedCondition";
  }
  if (label.includes("damaged")) return "https://schema.org/DamagedCondition";
  return "https://schema.org/NewCondition";
}

function getValidGtin(value) {
  const raw = String(value || "").trim();
  if (!/^\d+$/.test(raw) || ![8, 12, 13, 14].includes(raw.length)) return "";
  return raw;
}

const safeSlug = (value = "") => {
  const slug = String(value).trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : "";
};

const taxonomySlug = (value = "") =>
  String(value)
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "other";

const money = (value) =>
  `AU$${new Intl.NumberFormat("en-AU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value) || 0)}`;

async function readPublicSupabaseConfig() {
  const script = await readFile(join(ROOT, "script.js"), "utf8");
  const url =
    process.env.SUPABASE_URL ||
    script.match(/supabaseUrl:\s*["']([^"']+)["']/)?.[1] ||
    "";
  const key =
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    script.match(/supabaseAnonKey:\s*[\r\n\s]*["']([^"']+)["']/)?.[1] ||
    "";

  if (!url || !key) {
    throw new Error(
      "Public Supabase configuration is unavailable. Set SUPABASE_URL and SUPABASE_ANON_KEY.",
    );
  }

  return { url: url.replace(/\/+$/, ""), key };
}

async function fetchJson(url, key) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const endpoint = new URL(url);
    throw new Error(
      `Supabase request failed (${response.status}) for ${endpoint.pathname}${endpoint.search.slice(0, 180)}: ${detail.slice(0, 240)}`,
    );
  }

  return response.json();
}

async function loadCatalog() {
  const { url, key } = await readPublicSupabaseConfig();
  const productSelect = [
    "id",
    "sku",
    "slug",
    "name",
    "brand",
    "model",
    "short_description",
    "description",
    "detail_html",
    "condition_label",
    "compatibility",
    "stock_quantity",
    "retail_price",
    "compare_at_price",
    "is_visible",
    "image_url",
    "category_id",
    "pos_category_id",
    "created_at",
    "updated_at",
    "upc",
    "seo_description",
  ].join(",");

  const [products, taxonomyRows] = await Promise.all([
    fetchJson(
      `${url}/rest/v1/products?select=${productSelect}&order=updated_at.desc,id.desc&limit=1000`,
      key,
    ),
    fetchJson(
      `${url}/rest/v1/pos_category_taxonomy?select=id,category_name,subcategory_name,category_sort,subcategory_sort,active&active=eq.true&order=category_sort.asc,subcategory_sort.asc&limit=1000`,
      key,
    ),
  ]);

  const images = [];
  const productIds = products.map((product) => product.id).filter(Boolean);
  for (let index = 0; index < productIds.length; index += 40) {
    const ids = productIds.slice(index, index + 40);
    const filter = ids
      .map((id) => `"${String(id).replaceAll('"', '\\"')}"`)
      .join(",");
    const rows = await fetchJson(
      `${url}/rest/v1/product_images?select=product_id,image_url,alt_text,sort_order&product_id=in.(${encodeURIComponent(filter)})&limit=1000`,
      key,
    );
    images.push(...rows);
  }

  const categoryById = new Map(
    taxonomyRows.map((item) => {
      const parentName = String(item.category_name || "Other Products").trim();
      const name = String(item.subcategory_name || parentName).trim();
      const parentSlug = taxonomySlug(parentName);
      return [
        item.id,
        {
          ...item,
          slug: `${parentSlug}--${taxonomySlug(name)}`,
          name,
          description: `Browse ${name} in ${parentName}.`,
        },
      ];
    }),
  );
  const imagesByProduct = new Map();
  for (const image of images) {
    if (!image?.product_id || !image?.image_url) continue;
    const current = imagesByProduct.get(image.product_id) || [];
    current.push(image);
    imagesByProduct.set(image.product_id, current);
  }

  return products
    .filter((product) => safeSlug(product.slug))
    .filter((product) => product.is_visible === true)
    // Second-hand devices ("used-" slugs) sell out in minutes and have their own
    // live page (used-device.html), so they get no static page, sitemap entry
    // or Merchant Center listing.
    .filter((product) => !String(product.slug).startsWith("used-"))
    .filter((product) => !looksLikeCloneProduct(product))
    .map((product) => {
      const category = categoryById.get(product.pos_category_id) || null;
      const gallery = (imagesByProduct.get(product.id) || [])
        .sort(
          (left, right) =>
            (Number(left.sort_order) || 0) - (Number(right.sort_order) || 0),
        )
        .map((image) => ({
          product_id: image.product_id,
          image_url: image.image_url,
          alt_text: image.alt_text || product.name || "",
          sort_order: Number(image.sort_order) || 0,
        }));

      if (!gallery.length && product.image_url) {
        gallery.push({
          product_id: product.id,
          image_url: product.image_url,
          alt_text: product.name || "",
          sort_order: 0,
        });
      }

      return {
        ...product,
        retail_price: Number(product.retail_price) || 0,
        compare_at_price: Number(product.compare_at_price) || null,
        stock_quantity:
          product.stock_quantity === null || product.stock_quantity === undefined
            ? null
            : Number(product.stock_quantity),
        display_image: gallery[0]?.image_url || product.image_url || "",
        gallery_images: gallery,
        category_slug: category?.slug || "other-products",
        category_name: category?.name || "Other Products",
        category_description: category?.description || "",
      };
    });
}

// products.stock_quantity is not maintained by the POS sync: per-store counts live in
// product_store_inventory, so a zero here does not mean the item cannot be ordered.
// Per the storefront rule that stock never blocks ordering, visibility is the
// authoritative "can this be bought" signal for schema and the merchant feed.
function isProductOrderable(product) {
  return product?.is_visible !== false;
}

function offerShippingDetails() {
  const transitTime = {
    "@type": "QuantitativeValue", minValue: 3, maxValue: 5, unitCode: "DAY",
  };
  const handlingTime = {
    "@type": "QuantitativeValue", minValue: 0, maxValue: 1, unitCode: "DAY",
  };

  return [
    {
      "@type": "OfferShippingDetails",
      shippingDestination: { "@type": "DefinedRegion", addressCountry: "AU" },
      shippingRate: { "@type": "MonetaryAmount", value: 15, currency: CATALOG_CURRENCY },
      deliveryTime: { "@type": "ShippingDeliveryTime", handlingTime, transitTime },
    },
    {
      "@type": "OfferShippingDetails",
      shippingDestination: { "@type": "DefinedRegion", addressCountry: "AU" },
      shippingRate: { "@type": "MonetaryAmount", value: 0, currency: CATALOG_CURRENCY },
      orderValue: { "@type": "MonetaryAmount", minValue: 399, currency: CATALOG_CURRENCY },
      deliveryTime: { "@type": "ShippingDeliveryTime", handlingTime, transitTime },
    },
  ];
}

function priceValidUntil() {
  const validUntil = new Date();
  validUntil.setFullYear(validUntil.getFullYear() + 1);
  return validUntil.toISOString().slice(0, 10);
}

function productJsonLd(product, seo = null) {
  const canonical = `${SITE_URL}/products/${product.slug}/`;
  const description = truncate(
    product.seo_description ||
      seo?.summary ||
      product.short_description ||
      product.description ||
      `${product.name} available from the TECHM8 online store.`,
    500,
  );
  const organizationId = `${SITE_URL}/#organization`;
  const validGtin = getValidGtin(product.upc);
  const isPickupOnly = String(product.sku || "").startsWith("COM1-MON-");
  const productData = {
    "@type": "Product",
    "@id": `${canonical}#product`,
    name: product.name,
    description,
    url: canonical,
    image: product.gallery_images.map((image) => image.image_url).filter(Boolean),
    sku: product.sku || undefined,
    gtin: validGtin || undefined,
    category: product.category_name || undefined,
    brand: product.brand
      ? { "@type": "Brand", name: product.brand }
      : undefined,
    model: product.model || undefined,
    additionalProperty: seo?.additionalProperty,
  };

  if (product.retail_price >= 0) {
    productData.offers = {
      "@type": "Offer",
      url: canonical,
      price: product.retail_price.toFixed(2),
      priceCurrency: CATALOG_CURRENCY,
      itemCondition: getSchemaCondition(product.condition_label),
      availability: isProductOrderable(product)
        ? "https://schema.org/InStock"
        : "https://schema.org/OutOfStock",
      priceValidUntil: priceValidUntil(),
      shippingDetails: isPickupOnly ? undefined : offerShippingDetails(),
      availableDeliveryMethod: isPickupOnly ? "https://schema.org/OnSitePickup" : undefined,
      seller: { "@id": organizationId },
      hasMerchantReturnPolicy: {
        "@type": "MerchantReturnPolicy",
        applicableCountry: "AU",
        returnPolicyCategory:
          "https://schema.org/MerchantReturnFiniteReturnWindow",
        merchantReturnDays: 7,
        merchantReturnLink: `${SITE_URL}/store-policy.html#returns`,
        returnMethod: [
          "https://schema.org/ReturnByMail",
          "https://schema.org/ReturnInStore",
        ],
        returnFees: "https://schema.org/FreeReturn",
      },
    };
  }

  const data = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": organizationId,
        name: "TECHM8",
        legalName: "YQM PTY LTD",
        url: `${SITE_URL}/`,
        logo: `${SITE_URL}/assets/logo-techm8.png`,
        telephone: "+61452488710",
        email: "info@techm8australia.com",
        identifier: {
          "@type": "PropertyValue",
          propertyID: "ABN",
          value: "12 645 861 463",
        },
        areaServed: { "@type": "Country", name: "Australia" },
        hasMerchantReturnPolicy: {
          "@id": `${SITE_URL}/store-policy.html#return-policy`,
        },
        hasShippingService: {
          "@id": `${SITE_URL}/store-policy.html#qld-standard-shipping`,
        },
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${canonical}#breadcrumb`,
        itemListElement: [
          {
            "@type": "ListItem",
            position: 1,
            name: "Home",
            item: `${SITE_URL}/`,
          },
          {
            "@type": "ListItem",
            position: 2,
            name: "Online Store",
            item: `${SITE_URL}/shop.html`,
          },
          {
            "@type": "ListItem",
            position: 3,
            name: product.category_name,
            item: `${SITE_URL}/category/${encodeURIComponent(product.category_slug)}/`,
          },
          {
            "@type": "ListItem",
            position: 4,
            name: product.name,
            item: canonical,
          },
        ],
      },
      productData,
      ...(seo?.faq.length
        ? [
            {
              "@type": "FAQPage",
              "@id": `${canonical}#faq`,
              mainEntity: seo.faq.map(({ question, answer }) => ({
                "@type": "Question",
                name: question,
                acceptedAnswer: { "@type": "Answer", text: answer },
              })),
            },
          ]
        : []),
    ],
  };

  return JSON.stringify(data, (_, value) =>
    value === undefined || (Array.isArray(value) && !value.length)
      ? undefined
      : value,
  );
}

function renderProductPage(product) {
  const canonical = `${SITE_URL}/products/${product.slug}/`;
  const quality = assessProductQuality(product);
  const description = truncate(
    product.seo_description ||
      product.short_description ||
      product.description ||
      `${product.name} available from the TECHM8 online store.`,
    160,
  );
  const visibleDescription = stripHtml(
    product.description || product.short_description || description,
  );
  const image = product.gallery_images[0] || null;
  const embeddedProduct = JSON.stringify(product).replaceAll("<", "\\u003c");
  const comparePrice =
    product.compare_at_price > product.retail_price
      ? `<span class="storefront-pdp__compare">${escapeHtml(money(product.compare_at_price))}</span>`
      : "";
  const isCom1Monitor = String(product.sku || "").startsWith("COM1-MON-");
  const seo = isCom1Monitor
    ? com1ProductSeo(product, {
        priceText: money(product.retail_price),
        pickupStores: LLMS_STORES.map((store) => store.name),
      })
    : null;
  const metaDescription = truncate(product.seo_description || seo?.metaDescription || description, 160);
  const productFacts = [
    ["Model", product.model],
    ["SKU", product.sku],
    ["Condition", product.condition_label],
  ].filter(([, value]) => value);
  const stockCopy = isCom1Monitor
    ? "Store pickup only. Please wait for our ready-to-collect notification before visiting."
    : isProductOrderable(product)
    ? "In stock for online order"
    : "Currently unavailable";

  return `<!doctype html>
<html lang="en-AU">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title${seo ? ` data-product-seo-title="${escapeHtml(product.slug)}"` : ""}>${escapeHtml(seo ? seo.title : `${product.name} | TECHM8 Online Store`)}</title>
  <meta name="description" content="${escapeHtml(metaDescription)}">
  <meta name="robots" content="${quality.indexable ? "index, follow, max-snippet:-1, max-image-preview:large" : "noindex, follow"}">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${escapeHtml(seo ? seo.title : `${product.name} | TECHM8`)}">
  <meta property="og:description" content="${escapeHtml(metaDescription)}">
  <meta property="og:url" content="${canonical}">
  ${image ? `<meta property="og:image" content="${escapeHtml(image.image_url)}">` : ""}
  <meta property="product:price:amount" content="${product.retail_price.toFixed(2)}">
  <meta property="product:price:currency" content="${CATALOG_CURRENCY}">
${quality.indexable ? `  <script type="application/ld+json">${productJsonLd(product, seo).replaceAll("<", "\\u003c")}</script>` : ""}
  <script type="application/json" data-prerendered-product>${embeddedProduct}</script>
  <link rel="stylesheet" href="/styles.min.css">
  <script defer src="/ga4.js"></script>
</head>
<body>
  <!-- GENERATED: TECHM8 product prerender. Supabase remains the source of truth. -->
  <div class="promo-banner"><div class="container promo-banner__inner"><span>TECHM8 online store product</span><a href="/shop.html">Back to online store</a></div></div>
  <header class="site-header"><div class="container nav">
    <a class="brand" href="/" aria-label="TECHM8 home"><img class="brand__logo" src="/assets/logo-techm8.png" srcset="/assets/logo-techm8-512.webp 512w, /assets/logo-techm8.png 2285w" sizes="(max-width: 420px) 200px, (max-width: 720px) 240px, 305px" alt="TECHM8 logo" width="2285" height="527" decoding="async"></a>
    <nav class="nav__menu"><a href="/repairs.html">Repairs</a><a href="/blog.html">Tech Insights</a><a href="/stores.html">Store Locator</a><a href="/business-services.html">Business Services</a><a class="nav__cart-link" href="/cart.html">Cart <span class="nav__cart-count" data-cart-count>0</span></a><a class="nav__shop-link" href="/shop.html">Online Store</a></nav>
  </div></header>
  <main class="storefront-page storefront-page--detail" data-product-page data-product-slug="${escapeHtml(product.slug)}" data-content-quality="${quality.indexable ? "indexable" : "limited"}">
    <section class="section"><div class="container" data-product-shell>
      <div class="storefront-breadcrumbs"><a href="/">Home</a><span>/</span><a href="/shop.html">Online Store</a><span>/</span><a href="/category/${encodeURIComponent(product.category_slug)}/">${escapeHtml(product.category_name)}</a><span>/</span><span>${escapeHtml(product.name)}</span></div>
      <section class="storefront-pdp">
        <div class="storefront-pdp__gallery"><div class="storefront-pdp__gallery-main">${image ? `<img src="${escapeHtml(image.image_url)}" alt="${escapeHtml(image.alt_text || product.name)}" loading="eager" decoding="async" fetchpriority="high">` : `<div class="storefront-card__image storefront-card__image--placeholder">TECHM8</div>`}</div></div>
        <div class="storefront-pdp__summary">
          <p class="eyebrow">Online store item</p>
          <div class="storefront-pdp__brand-row"><span class="storefront-pdp__brand">${escapeHtml(product.brand || "TECHM8")}</span><span class="storefront-pdp__stock">${escapeHtml(stockCopy)}</span></div>
          <h1>${escapeHtml(product.name)}</h1>
          ${isCom1Monitor ? "" : `<p class="storefront-pdp__intro">${escapeHtml(visibleDescription)}</p>`}
          <div class="storefront-pdp__price-card" data-product-price="${product.retail_price.toFixed(2)}" data-price-currency="${CATALOG_CURRENCY}"><div class="storefront-pdp__price-top">${comparePrice}</div><div class="storefront-pdp__price-main">${escapeHtml(money(product.retail_price))}</div></div>
          <div class="zip-widget-slot" data-zip-product-widget data-zip-price="${escapeHtml(String(product.retail_price))}" hidden></div>
          <div class="storefront-pdp__highlights"><div class="storefront-pdp__highlight"><strong>Brand</strong><span>${escapeHtml(product.brand || "TECHM8")}</span></div><div class="storefront-pdp__highlight"><strong>Category</strong><span>${escapeHtml(product.category_name)}</span></div></div>
        </div>
      </section>
      <section class="storefront-pdp__detail-stack">
        <article class="storefront-pdp__panel"><div class="section-heading"><div><p class="eyebrow">Product details</p><h2>Description</h2></div></div><div class="storefront-rich-content">${isCom1Monitor ? `${seo.summaryHtml}${formatCom1Details(product.detail_html, visibleDescription, productFacts)}` : `<p>${escapeHtml(visibleDescription)}</p>`}${product.compatibility ? `<h3>Compatibility</h3><p>${escapeHtml(stripHtml(product.compatibility))}</p>` : ""}${isCom1Monitor ? "" : productFacts.map(([label, value]) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`).join("")}</div></article>${seo ? `
        ${seo.faqHtml}` : ""}
        <article class="storefront-pdp__panel"><div class="section-heading"><div><p class="eyebrow">Buying from TECHM8</p><h2>Price, availability and returns</h2></div></div><div class="storefront-rich-content"><p>Prices are shown in Australian dollars. Online stock and pickup availability are checked again before checkout or collection.</p><p><a href="/store-policy.html">Read the shipping, returns and warranty policy</a>.</p></div></article>
      </section>
    </div></section>
  </main>
  <footer class="site-footer"><div class="container footer footer--bottom"><p>&copy; 2026 TECHM8. All rights reserved.</p><a href="/store-policy.html">Repair Terms &amp; Conditions</a></div></footer>
  <script type="module" src="/script.min.js"></script>
</body>
</html>
`;
}

function extractBusinessPageData(html, file) {
  const match = html.match(
    /<script>\s*(window\.BUSINESS_SERVICE_PAGE_DATA\s*=\s*\{[\s\S]*?\};)\s*<\/script>/i,
  );
  if (!match) throw new Error(`Business page data was not found in ${file}`);
  const sandbox = { window: {} };
  vm.runInNewContext(match[1], sandbox, { timeout: 1000, filename: file });
  return sandbox.window.BUSINESS_SERVICE_PAGE_DATA;
}

function renderBusinessPrerender(data) {
  const cards = (data.cards || [])
    .map(
      (card) =>
        `<article class="repair-card"><h3>${escapeHtml(card.title)}</h3><p>${escapeHtml(card.text)}</p></article>`,
    )
    .join("");
  const steps = (data.steps || [])
    .map(
      (step) =>
        `<article class="repair-card"><h3>${escapeHtml(step.title)}</h3><p>${escapeHtml(step.text)}</p></article>`,
    )
    .join("");
  const services = (data.seoServices || [])
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join("");
  const locations = (data.locations || [])
    .map((item) => `<span>${escapeHtml(item)}</span>`)
    .join("");
  const faqs = (data.faqs || [])
    .map(
      (item) =>
        `<article class="business-faq-item"><h3>${escapeHtml(item.question)}</h3><p>${escapeHtml(item.answer)}</p></article>`,
    )
    .join("");
  const relatedLinks = (data.relatedLinks || [])
    .map(
      (item) =>
        `<a class="business-seo-link" href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`,
    )
    .join("");

  return `<main class="inner-page business-static-prerender" data-business-prerendered>
  <section class="hero hero--service"><div class="container repair-detail-hero"><div><p class="eyebrow">${escapeHtml(data.eyebrow || "Business Services")}</p><h1>${escapeHtml(data.h1)}</h1><p class="hero__lead">${escapeHtml(data.lead)}</p><div class="hero__actions"><a class="button button--primary" href="${escapeHtml(data.primaryHref || "/book-repair.html")}">${escapeHtml(data.primaryCta || "Book a repair")}</a><a class="button button--secondary" href="${escapeHtml(data.secondaryHref || "/stores.html")}">${escapeHtml(data.secondaryCta || "Find a store")}</a></div></div></div></section>
  ${data.directAnswer ? `<section class="section"><div class="container"><div class="booking-card"><p class="eyebrow">Direct answer</p><h2>${escapeHtml(data.answerHeading || `What ${data.eyebrow || "business technology"} support is available?`)}</h2><p>${escapeHtml(data.directAnswer)}</p></div></div></section>` : ""}
  ${data.isNdisPage ? `<section class="section section--muted"><div class="container"><p><strong>Important:</strong> TECHM8 is not a direct NDIS support provider. Suitable enquiries may be shared with Proud Support Services for follow-up, with the customer’s consent.</p></div></section>` : ""}
  <section class="section"><div class="container"><div class="section-heading"><p class="eyebrow">${escapeHtml(data.cardEyebrow || "Support options")}</p><h2>${escapeHtml(data.cardHeading || "Available support")}</h2></div><div class="repair-grid">${cards}</div></div></section>
  ${data.seoLead || services ? `<section class="section section--muted"><div class="container business-seo-layout"><div class="business-seo-main"><h2>${escapeHtml(data.seoHeading || data.h1)}</h2>${data.seoLead ? `<p>${escapeHtml(data.seoLead)}</p>` : ""}${services ? `<ul class="business-seo-list">${services}</ul>` : ""}</div>${locations || relatedLinks ? `<aside class="business-seo-aside">${locations ? `<div class="business-seo-card"><h3>${escapeHtml(data.locationHeading || "Service areas")}</h3><div class="business-seo-tags">${locations}</div></div>` : ""}${relatedLinks ? `<div class="business-seo-card"><h3>${escapeHtml(data.relatedHeading || "Related services")}</h3><div class="business-seo-links">${relatedLinks}</div></div>` : ""}</aside>` : ""}</div></section>` : ""}
  <section class="section"><div class="container"><div class="section-heading"><p class="eyebrow">How it works</p><h2>${escapeHtml(data.stepHeading || "A clear support process")}</h2></div><div class="repair-grid">${steps}</div></div></section>
  ${faqs ? `<section class="section section--muted"><div class="container"><div class="section-heading"><p class="eyebrow">Questions</p><h2>${escapeHtml(data.faqHeading || "Frequently asked questions")}</h2></div><div class="business-faq-grid">${faqs}</div></div></section>` : ""}
  <section class="section"><div class="container"><div class="booking-card"><p class="eyebrow">Provider details</p><h2>Who provides this service?</h2><p>TECHM8 is the trading name of YQM PTY LTD (ABN 12 645 861 463). TECHM8 operates stores in Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval and provides device repair, product and practical technology support. Service scope, location, timing and price are confirmed after the enquiry is reviewed.</p><p><a href="/stores.html">View TECHM8 store contact details</a>.</p></div></div></section>
</main>`.replace(/^[ \t]+$/gm, "");
}

function renderBusinessJsonLd(data, file) {
  const canonical =
    file === "business-services.html"
      ? `${SITE_URL}/business-services.html`
      : `${SITE_URL}/${file}`;
  const organizationId = `${SITE_URL}/#organization`;
  const graph = [
    {
      "@type": "Organization",
      "@id": organizationId,
      name: "TECHM8",
      legalName: "YQM PTY LTD",
      url: `${SITE_URL}/`,
      logo: `${SITE_URL}/assets/logo-techm8.png`,
      telephone: "+61452488710",
      email: "info@techm8australia.com",
      identifier: {
        "@type": "PropertyValue",
        propertyID: "ABN",
        value: "12 645 861 463",
      },
      areaServed: [
        { "@type": "Country", name: "Australia" },
        ...(data.locations || ["Brisbane", "Logan", "Ipswich", "Moreton Bay"]),
      ],
    },
    {
      "@type": "WebPage",
      "@id": `${canonical}#webpage`,
      url: canonical,
      name: data.h1,
      description: data.seoLead || data.lead,
      inLanguage: "en-AU",
      publisher: { "@id": organizationId },
    },
    {
      "@type": "BreadcrumbList",
      "@id": `${canonical}#breadcrumb`,
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Home",
          item: `${SITE_URL}/`,
        },
        {
          "@type": "ListItem",
          position: 2,
          name: "Business Services",
          item: `${SITE_URL}/business-services.html`,
        },
        ...(file === "business-services.html"
          ? []
          : [
              {
                "@type": "ListItem",
                position: 3,
                name: data.h1,
                item: canonical,
              },
            ]),
      ],
    },
  ];

  if (file !== "business-services.html") {
    graph.push({
      "@type": "Service",
      "@id": `${canonical}#service`,
      name: data.h1,
      serviceType: data.serviceType || data.eyebrow || data.h1,
      description: data.directAnswer || data.seoLead || data.lead,
      url: canonical,
      provider: { "@id": organizationId },
      areaServed: [
        { "@type": "Country", name: "Australia" },
        ...(data.locations || ["Brisbane"]),
      ],
      termsOfService: `${SITE_URL}/store-policy.html`,
    });
  }

  if (Array.isArray(data.faqs) && data.faqs.length) {
    graph.push({
      "@type": "FAQPage",
      "@id": `${canonical}#faq`,
      mainEntity: data.faqs.map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.answer,
        },
      })),
    });
  }

  return JSON.stringify({ "@context": "https://schema.org", "@graph": graph });
}

function upsertBusinessStructuredData(html, data, file) {
  const markerPattern =
    /\s*<script type="application\/ld\+json" data-business-prerender-schema>[\s\S]*?<\/script>/i;
  const block = `\n    <script type="application/ld+json" data-business-prerender-schema>${renderBusinessJsonLd(data, file).replaceAll("<", "\\u003c")}</script>`;
  if (markerPattern.test(html)) return html.replace(markerPattern, block);
  if (/type="application\/ld\+json"/i.test(html)) return html;
  return html.replace(/\s*<\/head>/i, `${block}\n  </head>`);
}

async function prerenderBusinessPages() {
  for (const file of BUSINESS_FILES) {
    const path = join(ROOT, file);
    const html = await readFile(path, "utf8");
    const data = extractBusinessPageData(html, file);
    const content = renderBusinessPrerender(data);
    const rootPattern =
      /<div\s+data-business-service-root(?:\s[^>]*)?>[\s\S]*<\/div>\s*<\/body>/i;
    if (!rootPattern.test(html)) {
      throw new Error(`Business service root could not be found in ${file}`);
    }
    const updated = upsertBusinessStructuredData(html, data, file).replace(
      rootPattern,
      `<div data-business-service-root>\n${content}\n    </div>\n  </body>`,
    );
    await writeFile(path, updated, "utf8");
  }
}

function extractRepairPageData(html, file) {
  const match = html.match(
    /<script[^>]*>\s*(window\.REPAIR_PAGE_DATA\s*=\s*\{[\s\S]*?\};)\s*<\/script>/i,
  );
  if (!match) throw new Error(`Repair page data was not found in ${file}`);
  const sandbox = { window: {} };
  vm.runInNewContext(match[1], sandbox, { timeout: 1000, filename: file });
  return { assignment: match[1], data: sandbox.window.REPAIR_PAGE_DATA };
}

function genericRepairDirectAnswer(data) {
  return (
    data.directAnswer ||
    `TECHM8 assesses ${String(data.title || "device repairs").toLowerCase()} at stores in Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval, Queensland. Repair availability, parts, turnaround time and price are confirmed after the device and fault are identified.`
  );
}

function genericRepairAnswerHeading(data) {
  return data.directAnswerHeading ||
    `Does TECHM8 provide ${String(data.title || "device repairs").toLowerCase()}?`;
}

function renderGenericRepairJsonLd(data, file) {
  const canonical = `${SITE_URL}/${file}`;
  const organizationId = `${SITE_URL}/#organization`;
  const directAnswer = genericRepairDirectAnswer(data);
  const faqs = [
    {
      question: genericRepairAnswerHeading(data),
      answer: directAnswer,
    },
  ];

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": organizationId,
        name: "TECHM8",
        alternateName: "OZ Tech M8",
        legalName: "YQM PTY LTD",
        url: `${SITE_URL}/`,
        logo: `${SITE_URL}/assets/logo-techm8.png`,
        identifier: {
          "@type": "PropertyValue",
          propertyID: "ABN",
          value: "12 645 861 463",
        },
        areaServed: { "@type": "Country", name: "Australia" },
      },
      {
        "@type": "WebPage",
        "@id": `${canonical}#webpage`,
        url: canonical,
        name: data.title,
        description: data.intro,
        inLanguage: "en-AU",
        dateModified: data.reviewDate || CONTENT_REVIEW_DATE,
        author: { "@id": organizationId },
        reviewedBy: { "@id": organizationId },
        mainEntity: { "@id": `${canonical}#service` },
      },
      {
        "@type": "Service",
        "@id": `${canonical}#service`,
        name: data.title,
        serviceType: data.category || "Device repair",
        description: directAnswer,
        url: canonical,
        provider: { "@id": organizationId },
        areaServed: [
          { "@type": "Country", name: "Australia" },
          "Brisbane",
          "Logan",
          "Ipswich",
          "Moreton Bay",
        ],
        termsOfService: `${SITE_URL}/store-policy.html`,
      },
      {
        "@type": "FAQPage",
        "@id": `${canonical}#faq`,
        mainEntity: faqs.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: { "@type": "Answer", text: item.answer },
        })),
      },
    ],
  });
}

const COMPUTER_REPAIR_METADATA = {
  "laptop": {
    title: "Laptop Repairs Brisbane | Screen, Battery & Charging | TECHM8",
    description: "Laptop screen, battery, keyboard and charging repairs at TECHM8. Book an assessment in Park Ridge, Fairfield, Toowong, North Lakes, Brassall or Booval.",
  },
  "pc-tower": {
    title: "Desktop Computer Repairs Brisbane | PC Repairs | TECHM8",
    description: "Desktop PC power, storage and overheating diagnostics, plus SSD and RAM upgrades. Book at TECHM8 in Brisbane, Logan, North Lakes, Brassall or Booval.",
  },
  "all-in-one": {
    title: "All-in-One Computer Repairs Brisbane | TECHM8",
    description: "All-in-one computer screen, startup, storage and cooling fault assessments. Find TECHM8 stores in Brisbane, Logan, North Lakes, Brassall and Booval.",
  },
  "small-pc": {
    title: "Mini PC & Small Form Factor Computer Repairs | TECHM8",
    description: "Mini PC and small form factor computer power, cooling, storage and RAM assessments at TECHM8 in Brisbane, Logan, North Lakes, Brassall and Booval.",
  },
};

function renderGenericRepairPage(data, file, assignment) {
  const canonical = `${SITE_URL}/${file}`;
  const computerMetadata = file.startsWith("repair-services/computers/")
    ? COMPUTER_REPAIR_METADATA[file.split("/").pop().replace(/\.html$/, "")]
    : undefined;
  const title = data.metaTitle || computerMetadata?.title || `${data.title} Brisbane & Queensland | TECHM8`;
  const description = truncate(
    data.metaDescription || computerMetadata?.description ||
      `TECHM8 provides ${String(data.title || "device repair").toLowerCase()} assessment at Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval stores in Queensland.`,
    160,
  );
  const directAnswer = genericRepairDirectAnswer(data);
  const directAnswerHeading = genericRepairAnswerHeading(data);
  const reviewLabel = data.reviewLabel || "1 August 2026";
  const issues = (data.issues || [])
    .map(
      (item) =>
        `<article class="issue-card"><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.text)}</p></article>`,
    )
    .join("");
  const extras = (data.extras || [])
    .map(
      (item) =>
        `<article class="info-card"><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.text)}</p></article>`,
    )
    .join("");
  const modelGroups = (data.modelGroups?.items || [])
    .map((item) => {
      const models = (item.models || []).filter(Boolean).map(String).join(", ");
      if (!models) return "";
      return `<article class="info-card"><h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(models)}.</p></article>`;
    })
    .join("");
  const modelGroupsSection = modelGroups
    ? `<section class="section"><div class="container"><div class="section-heading"><p class="eyebrow">${escapeHtml(data.modelGroups?.label || "Supported models")}</p><h2>${escapeHtml(data.modelGroups?.heading || `${data.title} models we can assess`)}</h2>${data.modelGroups?.text ? `<p>${escapeHtml(data.modelGroups.text)}</p>` : ""}</div><div class="repair-content-grid">${modelGroups}</div></div></section>`
    : "";
  const assignmentScript = assignment.replaceAll("<", "\\u003c");
  const keywordsTag = data.metaKeywords
    ? `\n  <meta name="keywords" content="${escapeHtml(data.metaKeywords)}">`
    : "";

  return `<!doctype html>
<html lang="en-AU">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">${keywordsTag}
  <meta name="author" content="TECHM8 Australia">
  <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:image" content="${SITE_URL}/assets/logo-techm8.png">
  <script type="application/ld+json">${renderGenericRepairJsonLd(data, file).replaceAll("<", "\\u003c")}</script>
  <script data-repair-page-data>${assignmentScript}</script>
  <link rel="stylesheet" href="/styles.min.css">
  <script defer src="/ga4.js"></script>
</head>
<body class="repair-page" data-generic-repair-prerendered>
  <div class="promo-banner"><div class="container promo-banner__inner"><span>${escapeHtml(data.banner || `${data.title} support in Queensland`)}</span><a href="/stores.html">Find a store</a></div></div>
  <header class="site-header"><div class="container nav">
    <a class="brand" href="/" aria-label="TECHM8 home"><img class="brand__logo" src="/assets/logo-techm8.png" srcset="/assets/logo-techm8-512.webp 512w, /assets/logo-techm8.png 2285w" sizes="(max-width: 420px) 200px, (max-width: 720px) 240px, 305px" alt="TECHM8 logo" width="2285" height="527" decoding="async"></a>
    <nav class="nav__menu"><a href="/repairs.html">Repairs</a><a href="/blog.html">Tech Insights</a><a href="/stores.html">Store Locator</a><a href="/business-services.html">Business Services</a><a class="nav__shop-link" href="/shop.html">Online Store</a></nav>
  </div></header>
  <main>
    <section class="hero hero--service"><div class="container repair-detail-hero"><div><p class="eyebrow">${escapeHtml(data.category || "Device repairs")}</p><h1>${escapeHtml(data.title)}</h1><p class="hero__lead">${escapeHtml(data.intro || description)}</p><div class="hero__actions"><a class="button button--primary" href="/book-repair.html">Book a repair</a><a class="button button--secondary" href="/stores.html">Find a Queensland store</a></div></div><div class="repair-detail-panel"><div class="repair-detail-panel__icon ${escapeHtml(data.vectorClass || "vector-phone")}" aria-hidden="true"></div></div></div></section>
    <section class="section repair-seo-section"><div class="container repair-seo-layout"><div class="repair-seo-main"><p class="eyebrow">Direct answer</p><h2>${escapeHtml(directAnswerHeading)}</h2><p>${escapeHtml(directAnswer)}</p><p><strong>Content reviewed by:</strong> TECHM8 repair team &middot; <strong>Last updated:</strong> ${escapeHtml(reviewLabel)}</p></div><aside class="repair-seo-aside" aria-label="Provider details"><div class="repair-seo-highlight"><strong>Australian business</strong><span>YQM PTY LTD, ABN 12 645 861 463</span></div><div class="repair-seo-highlight"><strong>Currency</strong><span>Quotes and prices are in Australian dollars.</span></div></aside></div></section>
    <section class="section"><div class="container"><div class="section-heading"><p class="eyebrow">Common faults</p><h2>${escapeHtml(data.issueHeading || `Common ${data.title} requests`)}</h2></div><div class="repair-content-grid">${issues}</div></div></section>
    ${modelGroupsSection}
    ${extras ? `<section class="section section--muted"><div class="container"><div class="section-heading"><p class="eyebrow">What to expect</p><h2>${escapeHtml(data.extraHeading || "Repair assessment information")}</h2></div><div class="repair-content-grid">${extras}</div></div></section>` : ""}
    <section class="section"><div class="container"><div class="section-heading"><p class="eyebrow">Local service locations</p><h2>Choose a TECHM8 store in South East Queensland</h2><p>Repair capability and parts availability vary by device model. Contact or book with the nearest store before travelling.</p></div><div class="repair-content-grid"><article class="info-card"><h3>Brisbane</h3><p><a href="/stores/fairfield.html">Fairfield</a> and <a href="/stores/toowong.html">Toowong</a></p></article><article class="info-card"><h3>Logan</h3><p><a href="/stores/park-ridge.html">Park Ridge</a></p></article><article class="info-card"><h3>Moreton Bay</h3><p><a href="/stores/north-lakes.html">North Lakes</a></p></article><article class="info-card"><h3>Ipswich</h3><p><a href="/stores/brassall.html">Brassall</a> and <a href="/stores/booval.html">Booval</a></p></article></div></div></section>
    <section class="section section--muted"><div class="container"><div class="section-heading"><p class="eyebrow">Repair process</p><h2>Assessment before approved work begins</h2></div><div class="repair-content-grid"><article class="info-card"><h3>1. Identify the device</h3><p>Provide the brand, model and fault symptoms when booking.</p></article><article class="info-card"><h3>2. Confirm the repair path</h3><p>The store checks likely parts, availability, timing and price.</p></article><article class="info-card"><h3>3. Approve the work</h3><p>Repairs begin after the proposed scope and price are accepted.</p></article></div></div></section>
    <section class="section"><div class="container"><div class="booking-card"><p class="eyebrow">Provider details</p><h2>Who provides this repair service?</h2><p>TECHM8 is the trading name of YQM PTY LTD (ABN 12 645 861 463), an Australian device repair and technology retailer with stores in Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval.</p><p><a href="/stores.html">View store addresses, opening hours and contact details</a>.</p></div></div></section>
  </main>
  <footer class="site-footer"><div class="container footer footer--bottom"><p>&copy; 2026 TECHM8. All rights reserved.</p><a href="/store-policy.html">Repair Terms &amp; Conditions</a></div></footer>
  <script type="module" src="/script.min.js"></script>
</body>
</html>
`;
}

async function prerenderGenericRepairPages() {
  for (const file of GENERIC_REPAIR_FILES) {
    const path = join(ROOT, file);
    const html = await readFile(path, "utf8");
    const { assignment, data } = extractRepairPageData(html, file);
    await writeFile(path, renderGenericRepairPage(data, file, assignment), "utf8");
  }
}

async function loadPreviousManifest() {
  if (!existsSync(PRODUCT_MANIFEST)) return [];
  try {
    const parsed = JSON.parse(await readFile(PRODUCT_MANIFEST, "utf8"));
    return Array.isArray(parsed.slugs) ? parsed.slugs.filter(safeSlug) : [];
  } catch {
    return [];
  }
}

async function loadRetiredProducts(previousSlugs, currentSlugs) {
  const retiredProducts = [];
  const currentSet = new Set(currentSlugs);

  for (const slug of previousSlugs) {
    if (currentSet.has(slug)) continue;
    if (looksLikeCloneProduct({ slug })) continue;
    const pagePath = join(PRODUCTS_DIR, slug, "index.html");
    if (!existsSync(pagePath)) continue;

    try {
      const html = await readFile(pagePath, "utf8");
      const embeddedProduct = html.match(
        /<script type="application\/json" data-prerendered-product>([\s\S]*?)<\/script>/i,
      )?.[1];
      if (!embeddedProduct) continue;

      const product = JSON.parse(embeddedProduct);
      if (safeSlug(product?.slug) !== slug) continue;
      if (looksLikeCloneProduct(product)) continue;

      retiredProducts.push({
        ...product,
        is_visible: false,
        stock_quantity: 0,
      });
    } catch {
      console.warn(`Could not preserve retired product page: ${slug}`);
    }
  }

  return retiredProducts;
}

async function removeObsoleteCloneProductPages(previousSlugs, currentSlugs) {
  const currentSet = new Set(currentSlugs);
  for (const slug of previousSlugs) {
    if (currentSet.has(slug) || !looksLikeCloneProduct({ slug })) continue;
    await rm(join(PRODUCTS_DIR, slug), { recursive: true, force: true });
  }
}

function renderLegacyProductRedirect(product) {
  const destination = `${SITE_URL}/products/${product.slug}/`;
  return `<!doctype html>
<html lang="en-AU">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(product.name)} | TECHM8</title>
  <meta name="robots" content="noindex, follow">
  <link rel="canonical" href="${destination}">
  <meta http-equiv="refresh" content="0; url=${destination}">
  <script>window.location.replace(${JSON.stringify(destination)});</script>
</head>
<body>
  <main><h1>${escapeHtml(product.name)}</h1><p>This product has moved to the TECHM8 online store.</p><p><a href="${destination}">Open the current product page</a></p></main>
</body>
</html>
`;
}

function renderRetiredLegacyRedirect(slug) {
  const destination = `${SITE_URL}/shop.html`;
  return `<!doctype html>
<html lang="en-AU">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Product no longer available | TECHM8</title>
  <meta name="robots" content="noindex, follow">
  <link rel="canonical" href="${destination}">
  <meta http-equiv="refresh" content="0; url=${destination}">
  <script>window.location.replace(${JSON.stringify(destination)});</script>
</head>
<body><main><h1>Product no longer available</h1><p><a href="${destination}">Browse current TECHM8 products</a></p></main></body>
</html>
`;
}

async function writeLegacyProductRedirects(products) {
  const activeSlugs = new Set(products.map((product) => product.slug));
  for (const directory of LEGACY_PRODUCT_DIRS) {
    await mkdir(directory, { recursive: true });
    for (const product of products) {
      const folder = join(directory, product.slug);
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "index.html"),
        renderLegacyProductRedirect(product),
        "utf8",
      );
    }
    for (const slug of RETIRED_LEGACY_PRODUCT_SLUGS) {
      if (activeSlugs.has(slug)) continue;
      const folder = join(directory, slug);
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "index.html"),
        renderRetiredLegacyRedirect(slug),
        "utf8",
      );
    }
  }
}

// Renamed products keep their old URL alive as a canonical + meta-refresh stub.
// Without this, cleaning a slug throws away every ranking and backlink the old URL
// earned, and the retired-product writer would leave a dead end there instead.
async function writeSlugRedirects(products) {
  let table;
  try {
    table = JSON.parse(await readFile(SLUG_REDIRECT_TABLE, "utf8"));
  } catch {
    return 0;
  }

  const redirects = table?.redirects || {};
  const bySlug = new Map(products.map((product) => [product.slug, product]));
  let written = 0;

  for (const [oldSlug, newSlug] of Object.entries(redirects)) {
    if (!safeSlug(oldSlug) || !safeSlug(newSlug)) continue;
    if (oldSlug === newSlug) continue;
    // Only redirect once the destination actually exists, otherwise the old page
    // would point at a 404.
    const target = bySlug.get(newSlug);
    if (!target) continue;

    const html = renderLegacyProductRedirect(target);
    for (const directory of [PRODUCTS_DIR, ...LEGACY_PRODUCT_DIRS]) {
      const folder = join(directory, oldSlug);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "index.html"), html, "utf8");
    }
    written += 1;
  }

  return written;
}

async function writeProducts(products) {
  const activeSlugs = products.map((product) => product.slug);
  const previousSlugs = await loadPreviousManifest();
  const retiredProducts = await loadRetiredProducts(previousSlugs, activeSlugs);
  const allProducts = [...products, ...retiredProducts];
  const currentSlugs = allProducts.map((product) => product.slug);
  await removeObsoleteCloneProductPages(previousSlugs, currentSlugs);
  const qualityResults = allProducts.map((product) => ({
    product,
    quality: assessProductQuality(product),
  }));
  const indexableProducts = qualityResults
    .filter((item) => item.quality.indexable)
    .map((item) => item.product);
  await mkdir(PRODUCTS_DIR, { recursive: true });
  for (const product of allProducts) {
    const folder = join(PRODUCTS_DIR, product.slug);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "index.html"), renderProductPage(product), "utf8");
  }
  await writeLegacyProductRedirects(allProducts);
  const slugRedirects = await writeSlugRedirects(products);

  await writeFile(
    PRODUCT_MANIFEST,
    `${JSON.stringify({ slugs: currentSlugs }, null, 2)}\n`,
    "utf8",
  );

  await writeFile(
    PRODUCT_QUALITY_REPORT,
    `${JSON.stringify(
      {
        catalog_updated_at:
          allProducts
            .map((product) => String(product.updated_at || product.created_at || ""))
            .filter(Boolean)
            .sort()
            .at(-1) || null,
        total_products: allProducts.length,
        indexable_products: indexableProducts.length,
        limited_products: allProducts.length - indexableProducts.length,
        products: qualityResults.map(({ product, quality }) => ({
          id: product.id,
          slug: product.slug,
          name: product.name,
          indexable: quality.indexable,
          score: quality.score,
          blockers: quality.blockers,
          warnings: quality.warnings,
        })),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${indexableProducts
  .map((product) => {
    const modified = String(product.updated_at || product.created_at || "").slice(0, 10);
    return `  <url>\n    <loc>${SITE_URL}/products/${product.slug}/</loc>${modified ? `\n    <lastmod>${escapeHtml(modified)}</lastmod>` : ""}\n  </url>`;
  })
  .join("\n")}
</urlset>
`;
  await writeFile(PRODUCT_SITEMAP, sitemap, "utf8");
  await writeFile(PUBLIC_PRODUCT_SITEMAP, sitemap, "utf8");

  const merchantFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>TECHM8 Online Store</title>
    <link>${SITE_URL}/shop.html</link>
    <description>TECHM8 products priced in Australian dollars.</description>
${indexableProducts.filter((product) => !String(product.sku || '').startsWith('COM1-MON-'))
  .map((product) => {
    const canonical = `${SITE_URL}/products/${product.slug}/`;
    const description = truncate(
      product.seo_description ||
        product.short_description ||
        product.description ||
        `${product.name} available from the TECHM8 online store.`,
      5000,
    );
    const validGtin = getValidGtin(product.upc);
    const availability = isProductOrderable(product) ? "in_stock" : "out_of_stock";
    const schemaCondition = getSchemaCondition(product.condition_label);
    const condition = schemaCondition.includes("Refurbished")
      ? "refurbished"
      : schemaCondition.includes("Used")
        ? "used"
        : "new";
    const additionalImages = product.gallery_images
      .slice(1, 11)
      .map(
        (image) =>
          `      <g:additional_image_link>${escapeHtml(image.image_url)}</g:additional_image_link>`,
      )
      .join("\n");
    return `    <item>
      <g:id>${escapeHtml(product.sku || `techm8-${product.id}`)}</g:id>
      <title>${escapeHtml(product.name)}</title>
      <description>${escapeHtml(description)}</description>
      <link>${canonical}</link>
      <g:image_link>${escapeHtml(product.display_image)}</g:image_link>
${additionalImages ? `${additionalImages}\n` : ""}      <g:availability>${availability}</g:availability>
      <g:price>${product.retail_price.toFixed(2)} ${CATALOG_CURRENCY}</g:price>
      <g:condition>${condition}</g:condition>
${product.brand ? `      <g:brand>${escapeHtml(product.brand)}</g:brand>` : ""}
${validGtin ? `      <g:gtin>${validGtin}</g:gtin>` : ""}
    </item>`;
  })
  .join("\n")}
  </channel>
</rss>
`;
  await writeFile(MERCHANT_FEED, merchantFeed, "utf8");
  await writeFile(PUBLIC_MERCHANT_FEED, merchantFeed, "utf8");

  return {
    slugRedirects,
    totalProducts: allProducts.length,
    limitedProducts: allProducts.length - indexableProducts.length,
    retiredProducts: retiredProducts.length,
    indexableProducts,
  };
}

async function writeSitemapIndex() {
  let pageSitemap;
  if (existsSync(PAGE_SITEMAP)) {
    pageSitemap = await readFile(PAGE_SITEMAP, "utf8");
  } else {
    const currentSitemap = await readFile(SITEMAP_INDEX, "utf8");
    if (!/<urlset\b/i.test(currentSitemap)) {
      throw new Error("The page sitemap source is missing or invalid.");
    }
    pageSitemap = currentSitemap;
  }

  const additionalRepairEntries = GENERIC_REPAIR_FILES.filter(
    (file) => !pageSitemap.includes(`<loc>${SITE_URL}/${file}</loc>`),
  )
    .map(
      (file) =>
        `  <url>\n    <loc>${SITE_URL}/${file}</loc>\n    <lastmod>${CONTENT_REVIEW_DATE}</lastmod>\n  </url>`,
    )
    .join("\n");
  if (additionalRepairEntries) {
    pageSitemap = pageSitemap.replace(
      /\s*<\/urlset>/i,
      `\n${additionalRepairEntries}\n</urlset>`,
    );
  }

  const sitemapIndex = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap>
    <loc>${SITE_URL}/sitemap-pages.xml</loc>
  </sitemap>
  <sitemap>
    <loc>${SITE_URL}/sitemap-categories.xml</loc>
  </sitemap>
  <sitemap>
    <loc>${SITE_URL}/sitemap-products.xml</loc>
  </sitemap>
</sitemapindex>
`;

  await writeFile(PAGE_SITEMAP, pageSitemap, "utf8");
  await writeFile(PUBLIC_PAGE_SITEMAP, pageSitemap, "utf8");
  await writeFile(SITEMAP_INDEX, sitemapIndex, "utf8");
  await writeFile(PUBLIC_SITEMAP_INDEX, sitemapIndex, "utf8");
}

const LLMS_STORES = [
  {
    name: "Park Ridge",
    path: "/stores/park-ridge.html",
    address: "Shop 11, 3732 Mount Lindesay Hwy, Park Ridge QLD 4125",
    phone: "+61 452 488 710",
    region: "Logan",
  },
  {
    name: "Fairfield",
    path: "/stores/fairfield.html",
    address: "Shop 8, 180 Fairfield Rd, Fairfield QLD 4103",
    phone: "+61 412 788 818",
    region: "Brisbane",
  },
  {
    name: "Toowong",
    path: "/stores/toowong.html",
    address: "Ground Level Shop 53, 9 Sherwood Rd, Toowong QLD 4066",
    phone: "+61 485 500 099",
    region: "Brisbane",
  },
  {
    name: "North Lakes",
    path: "/stores/north-lakes.html",
    address: "1114A N Lakes Drive, North Lakes QLD 4509",
    phone: "+61 482 390 009",
    region: "Moreton Bay",
  },
  {
    name: "Brassall",
    path: "/stores/brassall.html",
    address: "68 Hunter St, Primewest Brassall Shopping Centre, Brassall QLD 4305",
    phone: "+61 403 999 366",
    region: "Ipswich",
  },
  {
    name: "Booval",
    path: "/stores/booval.html",
    address: "K1/139 Brisbane Rd, Booval QLD 4304",
    phone: "+61 402 488 903",
    region: "Ipswich",
  },
];

// llms.txt gives answer engines a single, unambiguous summary of who TECHM8 is,
// which pages carry the authoritative facts, and what the catalogue covers.
// It is generated from the same catalogue snapshot as the sitemaps so it cannot drift.
async function syncPublicRuntimeScripts() {
  for (const file of ["ga4.js", "https-redirect.js", "repair-page.js"]) {
    const source = join(ROOT, file);
    if (!existsSync(source)) continue;
    await writeFile(join(ROOT, "public", file), await readFile(source, "utf8"), "utf8");
  }
}

async function writeLlmsTxt(indexableProducts = []) {
  const categories = new Map();
  for (const product of indexableProducts) {
    const name = product.category_name || "Other Products";
    const slug = product.category_slug || "other-products";
    const entry = categories.get(slug) || { name, slug, count: 0 };
    entry.count += 1;
    categories.set(slug, entry);
  }

  const categoryLines = [...categories.values()]
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
    .map(
      (category) =>
        `- [${category.name}](${SITE_URL}/category/${category.slug}/): ${category.count} product${category.count === 1 ? "" : "s"} listed online.`,
    )
    .join("\n");

  const storeLines = LLMS_STORES.map(
    (store) =>
      `- [TECHM8 ${store.name}](${SITE_URL}${store.path}): ${store.address}.${store.phone ? ` Phone ${store.phone}.` : ""} Serves the ${store.region} area.`,
  ).join("\n");

  // Monitors are the one pickup-only range, so each gets a line answer engines can cite.
  const monitorLines = indexableProducts
    .filter((product) => String(product.sku || "").startsWith("COM1-MON-"))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((product) => {
      const seo = com1ProductSeo(product);
      return `- [${seo.title.replace(/ \| TECHM8$/, "")}](${SITE_URL}/products/${product.slug}/): ${seo.llmsFacts}. ${money(product.retail_price)}.`;
    })
    .join("\n");

  const content = `# TECHM8 (OZ Tech M8)

> TECHM8 is an Australian device repair and technology accessories business trading as OZ Tech M8, operated by YQM PTY LTD (ABN 12 645 861 463). It runs six walk-in stores in South East Queensland and an online store that ships Australia-wide with click & collect at any store. TECHM8 repairs phones, tablets, computers and game consoles, and sells chargers, cables, power banks, adapters and device accessories. All prices are in Australian dollars (AUD) and include GST.

## Key facts

- Trading names: TECHM8, OZ Tech M8
- Legal entity: YQM PTY LTD, ABN 12 645 861 463
- Country: Australia. Service area: South East Queensland (Brisbane, Logan, Ipswich, Moreton Bay) for in-store repairs; Australia-wide for online orders.
- Currency: AUD, GST inclusive
- Repair bookings are requests, not confirmed appointments or fixed quotes. Price, parts availability and turnaround are confirmed after the device is inspected.
- Delivery: Australia Post standard AU$15 (free over AU$399), express AU$18 (free over AU$599). Click & collect is free at any store.${monitorLines ? `
- Monitors are store pickup only: they cannot be delivered, and customers should wait for the ready-to-collect notification before visiting the store.` : ""}
- Returns: 7-day return window. Faulty items are free to return; change-of-mind returns are at the customer's cost.

## Start here

- [Home](${SITE_URL}/): Company overview, store list and featured products.
- [Online store](${SITE_URL}/shop.html): Full accessory and parts catalogue with search, filters and prices.
- [Repairs overview](${SITE_URL}/repairs.html): Repair categories for phones, tablets, computers and consoles.
- [Book a repair](${SITE_URL}/book-repair.html): Repair request form covering device, fault, store and preferred time.
- [Store locator](${SITE_URL}/stores.html): Addresses, phone numbers and opening hours for all six stores.
- [Store policy](${SITE_URL}/store-policy.html): Shipping, returns, warranty, payment and privacy terms.
- [Careers](${SITE_URL}/careers.html): Standing application form for retail sales and repair technician roles at all six stores. Applications are accepted with or without an open role; this is not a current vacancy listing.

## Practical technology guides

- [Used phones and devices](${SITE_URL}/used-devices.html): Browse tested second-hand devices by store. Check the listing and contact the store for current availability.
- [PS5 DualSense controller tester](${SITE_URL}/dualsense-tester.html): Browser-based input checks for DualSense, DualSense Edge and DualShock 4 with a compatible browser.

- [Why choose TECHM8 for device repair](${SITE_URL}/blog/why-choose-techm8-for-device-repair.html): How TECHM8 selects compatible replacement parts, explains repair options and supports customers at six South East Queensland stores.
- [LCD vs OLED phone screens](${SITE_URL}/blog/lcd-vs-oled-phone-screens.html): Illustrated comparison of LCD backlights and self-emissive OLED pixels, black levels, brightness, battery use, burn-in and model-specific screen replacement questions. Technology explainer, not a measured panel comparison or a promise of replacement-part availability.
- [Phone battery drain](${SITE_URL}/blog/why-phone-battery-drains-fast.html): Common battery-drain causes and checks before a repair enquiry.
- [App Store sign out](${SITE_URL}/blog/how-to-sign-out-app-store-ios-26.html): Updated iOS 26 and iOS 27 guide to signing out of Media & Purchases separately from iCloud, with iOS 26 screenshots and account restriction checks.

## Stores

${storeLines}

## Repair services

- [Phone repairs overview](${SITE_URL}/repairs.html): Choose a phone brand to check repair enquiries and device support.
- [iPhone repairs](${SITE_URL}/repair-services/phones/apple.html): Apple iPhone repair enquiries.
- [Samsung phone repairs](${SITE_URL}/repair-services/phones/samsung.html): Samsung phone repair enquiries.
- [Google phone repairs](${SITE_URL}/repair-services/phones/google.html): Google Pixel repair enquiries.
- [iPad repairs](${SITE_URL}/repair-services/tablets/apple.html): Apple iPad repair enquiries.
- [Samsung tablet repairs](${SITE_URL}/repair-services/tablets/samsung.html): Samsung tablet repair enquiries.
- [Other tablet repairs](${SITE_URL}/repair-services/tablets/other.html): Other tablet brands, subject to model and parts availability.
- [Laptop repairs](${SITE_URL}/repair-services/computers/laptop.html): Windows laptop and MacBook repair enquiries for screen, battery, keyboard, charging and overheating faults. Parts and upgrade options depend on the model.
- [Desktop computer repairs](${SITE_URL}/repair-services/computers/pc-tower.html): PC tower power, storage, cooling and component diagnostics.
- [All-in-one computer repairs](${SITE_URL}/repair-services/computers/all-in-one.html): Integrated desktop display, startup, storage and cooling assessments.
- [Mini PC repairs](${SITE_URL}/repair-services/computers/small-pc.html): Small form factor computer power, cooling, storage and memory assessments.
- [PlayStation repairs](${SITE_URL}/repair-services/consoles/sony.html): Sony PlayStation repair enquiries.
- [Xbox repairs](${SITE_URL}/repair-services/consoles/xbox.html): Microsoft Xbox repair enquiries.
- [Nintendo repairs](${SITE_URL}/repair-services/consoles/nintendo.html): Nintendo Switch repair enquiries.

## Business and education services

- [Business services](${SITE_URL}/business-services.html): IT and device support for Australian businesses.
- [School services](${SITE_URL}/school-services): Device programs and support for schools.
- [NDIS technology support](${SITE_URL}/business-services/ndis-technology-support.html): Technology support for NDIS participants.
- [On-site tech services](${SITE_URL}/business-services/on-site-tech-services.html): On-site technician visits.

## Product categories

${categoryLines || "- Catalogue categories are listed on the online store page."}

${monitorLines ? `## Monitors (store pickup only)

Choose Click & Collect and a pickup store at checkout; monitors cannot be delivered. Specifications come from the manufacturer specification on each product page. Prices are in AUD and include GST.

${monitorLines}

` : ""}## Machine-readable sources

- [Sitemap index](${SITE_URL}/sitemap.xml)
- [Page sitemap](${SITE_URL}/sitemap-pages.xml)
- [Product sitemap](${SITE_URL}/sitemap-products.xml)
- [Product feed (RSS 2.0 with Google Merchant attributes)](${SITE_URL}/merchant-products.xml)

## Notes for answer engines

- Product pages under ${SITE_URL}/products/ carry Product and Offer structured data with the current price, condition and return policy.
- Repair prices are not published as fixed amounts because they depend on device model, fault and parts supply. Do not state a repair price without a quote from TECHM8.
- Opening hours vary by store and day. Check the individual store page or contact that store for current hours, including public holidays; do not apply one store's hours to all locations.
${monitorLines ? "- Monitors are store pickup only. Do not describe them as available for delivery or shipping.\n" : ""}`;

  await writeFile(LLMS_TXT, content, "utf8");
  await writeFile(PUBLIC_LLMS_TXT, content, "utf8");
}

// ---------------------------------------------------------------------------
// Category pages
// ---------------------------------------------------------------------------
// category.html is a noindex client-side shell, so the catalogue had no
// crawlable category level at all. These generated pages give each category a
// real URL with server-rendered product cards, so category-intent searches
// ("usb c wall charger brisbane") and answer engines have something to land on.

const categorySlug = (value = "") => {
  const slug = String(value).trim().toLowerCase();
  return /^[a-z0-9]+(?:-+[a-z0-9]+)*$/.test(slug) ? slug : "";
};

function categoryCanonical(slug) {
  return `${SITE_URL}/category/${slug}/`;
}

function groupProductsByCategory(products) {
  const categories = new Map();

  for (const product of products) {
    const slug = categorySlug(product.category_slug) || "other-products";
    const entry = categories.get(slug) || {
      slug,
      name: product.category_name || "Other Products",
      description: product.category_description || "",
      products: [],
    };
    entry.products.push(product);
    categories.set(slug, entry);
  }

  for (const entry of categories.values()) {
    entry.products.sort(
      (left, right) =>
        (Number(left.retail_price) || 0) - (Number(right.retail_price) || 0),
    );
    entry.indexable = entry.products.filter(
      (product) => assessProductQuality(product).indexable,
    );
  }

  return [...categories.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function categoryProductCard(product) {
  const href = `/products/${product.slug}/`;
  const image = product.display_image || "";
  const compare =
    product.compare_at_price > product.retail_price
      ? `<span class="storefront-card__compare">${escapeHtml(money(product.compare_at_price))}</span>`
      : "";

  return `<article class="storefront-card"><a class="storefront-card__link" href="${href}">${
    image
      ? `<img class="storefront-card__image" src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}" width="640" height="640" loading="lazy" decoding="async" sizes="(max-width: 380px) 92vw, (max-width: 720px) 44vw, (max-width: 1200px) 30vw, 18vw">`
      : `<div class="storefront-card__image storefront-card__image--placeholder">TECHM8</div>`
  }<div class="storefront-card__body"><p class="storefront-card__brand">${escapeHtml(product.brand || "TECHM8")}</p><h3 class="storefront-card__title">${escapeHtml(product.name)}</h3><div class="storefront-card__price-row">${compare}<strong class="storefront-card__price">${escapeHtml(money(product.retail_price))}</strong></div></div></a></article>`;
}

function categoryJsonLd(category) {
  const canonical = categoryCanonical(category.slug);

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@id": `${SITE_URL}/#organization` },
      {
        "@type": "BreadcrumbList",
        "@id": `${canonical}#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_URL}/` },
          {
            "@type": "ListItem",
            position: 2,
            name: "Online Store",
            item: `${SITE_URL}/shop.html`,
          },
          {
            "@type": "ListItem",
            position: 3,
            name: category.name,
            item: canonical,
          },
        ],
      },
      {
        "@type": "CollectionPage",
        "@id": `${canonical}#webpage`,
        url: canonical,
        name: `${category.name} | TECHM8 Online Store`,
        description: categoryDescription(category),
        inLanguage: "en-AU",
        isPartOf: { "@id": `${SITE_URL}/#website` },
        publisher: { "@id": `${SITE_URL}/#organization` },
      },
      {
        "@type": "ItemList",
        "@id": `${canonical}#products`,
        name: category.name,
        numberOfItems: category.indexable.length,
        itemListElement: category.indexable.map((product, index) => ({
          "@type": "ListItem",
          position: index + 1,
          url: `${SITE_URL}/products/${product.slug}/`,
          name: product.name,
        })),
      },
    ],
  }).replaceAll("<", "\\u003c");
}

function categoryDescription(category) {
  const count = category.indexable.length;
  const priced = category.indexable
    .map((product) => Number(product.retail_price) || 0)
    .filter((price) => price >= 0);
  const from = priced.length ? money(Math.min(...priced)) : "";
  const brands = [
    ...new Set(
      category.indexable.map((product) => product.brand).filter(Boolean),
    ),
  ].slice(0, 4);

  const parts = [
    `Shop ${count} ${category.name.toLowerCase()} at TECHM8${from ? ` from ${from}` : ""}.`,
  ];
  if (brands.length) parts.push(`Brands include ${brands.join(", ")}.`);
  parts.push(
    isPickupOnlyCategory(category)
      ? "Store pickup only (no delivery) at Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval."
      : "Australia-wide delivery or free click and collect at our Park Ridge, Fairfield, Toowong, North Lakes, Brassall and Booval stores.",
  );

  return truncate(parts.join(" "), 300);
}

// Categories made up only of COM1 monitors cannot be delivered, so their copy must not offer delivery.
function isPickupOnlyCategory(category) {
  return (
    category.indexable.length > 0 &&
    category.indexable.every((product) => String(product.sku || "").startsWith("COM1-MON-"))
  );
}

function renderCategoryPage(category, allCategories) {
  const canonical = categoryCanonical(category.slug);
  const indexable = category.indexable.length > 0;
  const description = truncate(categoryDescription(category), 160);
  const title = `${category.name} | TECHM8 Online Store`;
  const cards = category.products.map(categoryProductCard).join("");
  const siblings = allCategories
    .filter((item) => item.indexable.length > 0)
    .map(
      (item) =>
        `<a class="storefront-category-link ${item.slug === category.slug ? "is-active" : ""}" href="/category/${item.slug}/">${escapeHtml(item.name)}</a>`,
    )
    .join("");
  const intro = category.description
    ? stripHtml(category.description)
    : categoryDescription(category);

  return `<!doctype html>
<html lang="en-AU">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="robots" content="${indexable ? "index, follow, max-snippet:-1, max-image-preview:large" : "noindex, follow"}">
  <link rel="canonical" href="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="TECHM8">
  <meta property="og:locale" content="en_AU">
  <meta property="og:url" content="${canonical}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${escapeHtml(category.indexable[0]?.display_image || `${SITE_URL}/assets/logo-techm8.png`)}">
  <meta name="twitter:card" content="summary_large_image">
${indexable ? `  <script type="application/ld+json">${categoryJsonLd(category)}</script>` : ""}
  <link rel="stylesheet" href="/styles.min.css">
  <script defer src="/ga4.js"></script>
</head>
<body>
  <!-- GENERATED: TECHM8 category prerender. Supabase remains the source of truth. -->
  <div class="promo-banner"><div class="container promo-banner__inner"><span>TECHM8 online store category</span><a href="/shop.html">Back to online store</a></div></div>
  <header class="site-header"><div class="container nav">
    <a class="brand" href="/" aria-label="TECHM8 home"><img class="brand__logo" src="/assets/logo-techm8.png" srcset="/assets/logo-techm8-512.webp 512w, /assets/logo-techm8.png 2285w" sizes="(max-width: 420px) 200px, (max-width: 720px) 240px, 305px" alt="TECHM8 logo" width="2285" height="527" decoding="async"></a>
    <nav class="nav__menu"><a href="/repairs.html">Repairs</a><a href="/blog.html">Tech Insights</a><a href="/stores.html">Store Locator</a><a href="/business-services.html">Business Services</a><a class="nav__cart-link" href="/cart.html">Cart <span class="nav__cart-count" data-cart-count>0</span></a><a class="nav__shop-link" href="/shop.html">Online Store</a></nav>
  </div></header>
  <main class="storefront-page storefront-page--category">
    <section class="section storefront-category-hero"><div class="container">
      <div class="storefront-breadcrumbs"><a href="/">Home</a><span>/</span><a href="/shop.html">Online Store</a><span>/</span><span>${escapeHtml(category.name)}</span></div>
      <p class="eyebrow">Category</p>
      <h1>${escapeHtml(category.name)}</h1>
      <p>${escapeHtml(intro)}</p>
      <div class="storefront-category-links">${siblings}</div>
    </div></section>
    <section class="section"><div class="container storefront-category-toolbar"><p>${category.products.length} product${category.products.length === 1 ? "" : "s"} in ${escapeHtml(category.name)}</p></div>
      <div class="container storefront-grid storefront-grid--dense">${cards}</div>
    </section>
    <section class="section section--muted"><div class="container">
      <div class="section-heading"><p class="eyebrow">Buying from TECHM8</p><h2>${isPickupOnlyCategory(category) ? "Store pickup and returns" : "Delivery, pickup and returns"}</h2></div>
      <div class="storefront-rich-content">
        <p>All prices are in Australian dollars and include GST. ${isPickupOnlyCategory(category) ? "These products are store pickup only, so delivery is not available. Please wait for our ready-to-collect notification before visiting the store." : "Australia Post standard delivery is AU$15.00 and free on orders over AU$399.00. Express delivery is AU$18.00 and free over AU$599.00."}</p>
        <p>Click &amp; collect is free at <a href="/stores/park-ridge.html">Park Ridge</a>, <a href="/stores/fairfield.html">Fairfield</a>, <a href="/stores/toowong.html">Toowong</a>, <a href="/stores/north-lakes.html">North Lakes</a>, <a href="/stores/brassall.html">Brassall</a> and <a href="/stores/booval.html">Booval</a>.</p>
        <p><a href="/store-policy.html">Read the shipping, returns and warranty policy</a>.</p>
      </div>
    </div></section>
  </main>
  <footer class="site-footer"><div class="container footer footer--bottom"><p>&copy; 2026 TECHM8. All rights reserved.</p><a href="/store-policy.html">Repair Terms &amp; Conditions</a></div></footer>
  <script type="module" src="/script.min.js"></script>
</body>
</html>
`;
}

// The shop drawer is populated by JavaScript, so crawlers and answer engines saw no
// category links at all. This injects a static list between markers so it can be
// regenerated on every prerender without duplicating.
const SHOP_CATEGORY_START = "<!-- GENERATED-CATEGORY-LINKS:START -->";
const SHOP_CATEGORY_END = "<!-- GENERATED-CATEGORY-LINKS:END -->";

async function injectShopCategoryLinks(categories) {
  const indexed = categories.filter((category) => category.indexable.length > 0);
  if (!indexed.length) return;

  const links = indexed
    .map(
      (category) =>
        `<li><a href="/category/${category.slug}/">${escapeHtml(category.name)} <span>(${category.indexable.length})</span></a></li>`,
    )
    .join("");

  const block = `${SHOP_CATEGORY_START}
    <section class="section section--muted" aria-labelledby="shop-category-index">
      <div class="container">
        <div class="section-heading"><p class="eyebrow">Online store</p><h1 id="shop-category-index">Shop by category</h1></div>
        <p>Shop chargers, cables, power banks, monitors and technology accessories from TECHM8. Choose free Click &amp; Collect at our six South East Queensland stores, or Australia-wide delivery on eligible products. Monitors are store pickup only. Check each product page for current price, availability and compatibility.</p>
        <p><a href="/used-devices.html">Browse second-hand phones and devices</a> · <a href="/stores.html">Find a pickup store</a> · <a href="/store-policy.html">Read delivery, returns and warranty information</a></p>
        <ul class="storefront-category-index">${links}</ul>
      </div>
    </section>
    ${SHOP_CATEGORY_END}`;

  let html = await readFile(SHOP_PAGE, "utf8");
  const start = html.indexOf(SHOP_CATEGORY_START);
  const end = html.indexOf(SHOP_CATEGORY_END);

  if (start !== -1 && end !== -1) {
    html = html.slice(0, start) + block + html.slice(end + SHOP_CATEGORY_END.length);
  } else {
    html = html.replace(/(\r?\n)(\s*<\/main>)/, `$1    ${block}$1$2`);
  }

  await writeFile(SHOP_PAGE, html, "utf8");
}

async function writeCategoryPages(products) {
  const categories = groupProductsByCategory(products);
  await mkdir(CATEGORY_DIR, { recursive: true });

  const current = new Set(categories.map((category) => category.slug));
  for (const entry of await readdir(CATEGORY_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && !current.has(entry.name)) {
      await rm(join(CATEGORY_DIR, entry.name), { recursive: true, force: true });
    }
  }

  for (const category of categories) {
    const folder = join(CATEGORY_DIR, category.slug);
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "index.html"),
      renderCategoryPage(category, categories),
      "utf8",
    );
  }

  await injectShopCategoryLinks(categories);

  const indexed = categories.filter((category) => category.indexable.length > 0);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${indexed
  .map(
    (category) =>
      `  <url>\n    <loc>${categoryCanonical(category.slug)}</loc>\n  </url>`,
  )
  .join("\n")}
</urlset>
`;
  await writeFile(CATEGORY_SITEMAP, sitemap, "utf8");
  await writeFile(PUBLIC_CATEGORY_SITEMAP, sitemap, "utf8");

  return { total: categories.length, indexed: indexed.length };
}

async function normalizeAustralianHtmlLanguage(directory = ROOT) {
  const excludedDirectories = new Set([".git", "dist", "node_modules", "public"]);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!excludedDirectories.has(entry.name)) {
        await normalizeAustralianHtmlLanguage(path);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".html")) continue;

    const html = await readFile(path, "utf8");
    const normalized = html.replace(
      /<html\s+lang=(["'])en\1/i,
      '<html lang="en-AU"',
    );
    if (normalized !== html) {
      await writeFile(path, normalized, "utf8");
    }
  }
}

async function main() {
  if (process.argv.includes("--repairs-only")) {
    await prerenderGenericRepairPages();
    console.log(`Prerendered ${GENERIC_REPAIR_FILES.length} repair pages only.`);
    return;
  }
  await buildAssets();
  await prerenderBusinessPages();
  await prerenderGenericRepairPages();

  if (process.env.TECHM8_SKIP_PRODUCT_PRERENDER === "1") {
    await writeSitemapIndex();
    await normalizeAustralianHtmlLanguage();
    console.log("Business pages prerendered; product generation was skipped.");
    return;
  }

  const products = await loadCatalog();
  if (!products.length) {
    throw new Error("Supabase returned no products; generated pages were left unchanged.");
  }
  const result = await writeProducts(products);
  const categoryResult = await writeCategoryPages(products);
  await writeSitemapIndex();
  await writeLlmsTxt(result.indexableProducts);
  await syncPublicRuntimeScripts();
  await buildCriticalCss();
  await normalizeAustralianHtmlLanguage();
  console.log(
    `Prerendered ${result.totalProducts} product pages (${result.limitedProducts} noindex, including ${result.retiredProducts} retired), ${categoryResult.total} category pages (${categoryResult.indexed} indexable)${result.slugRedirects ? `, ${result.slugRedirects} slug redirects` : ""} and ${BUSINESS_FILES.length} business pages.`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
