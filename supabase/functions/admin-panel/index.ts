import {
  createClient as createSupabaseClient,
  type SupabaseClient,
} from 'npm:@supabase/supabase-js@2.49.8'
import Stripe from 'npm:stripe@16.12.0'
import {
  applySucceededRefund,
  createOrderDocumentSignedUrl,
  ensureOrderDocument,
  finalizePaidOrder,
  notifyOrderEvent,
  recordOrderEvent,
} from '../_shared/order-commerce.ts'
import { isTransientZipError, zipRequest } from '../_shared/zip-payments.ts'
import { isTransientPayPalError, paypalRequest } from '../_shared/paypal-payments.ts'
import {
  buildAustraliaPostTrackingUrl,
  isValidAustraliaPostTrackingNumber,
  normalizeAustraliaPostTrackingNumber,
} from '../_shared/order-tracking.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const STORE_SORT_ORDER = ['park-ridge', 'fairfield', 'toowong', 'north-lakes', 'brassall', 'booval', 'warehouse-dispatch']
const PRODUCT_IMAGE_BUCKET = 'product-images'
const SUPER_ADMIN_ROLE = 'super_admin'
const CATALOG_EDIT_ROLES = new Set([SUPER_ADMIN_ROLE])
const ORDER_EDIT_ROLES = new Set([SUPER_ADMIN_ROLE, 'store_manager', 'staff'])
const ORDER_REFUND_ROLES = new Set([SUPER_ADMIN_ROLE, 'store_manager'])
const REPAIR_EDIT_ROLES = new Set([SUPER_ADMIN_ROLE, 'store_manager', 'staff'])
const INVENTORY_EDIT_ROLES = new Set([SUPER_ADMIN_ROLE, 'store_manager'])
const CUSTOMER_EDIT_ROLES = new Set([SUPER_ADMIN_ROLE])

type AdminContext = {
  id: number
  auth_user_id: string | null
  email: string | null
  display_name: string | null
  role: string
  store_slug: string | null
  is_active: boolean
}

type JsonRecord = Record<string, unknown>

type StripeZipStatus = {
  configured: boolean
  available: boolean
  preference: string | null
  value: string | null
  livemode: boolean | null
  error: string | null
}

// Keep this large admin function intentionally schema-agnostic until generated
// database types are added to the project. A concrete wrapper prevents
// ReturnType<typeof createClient> from collapsing generic query results to
// unknown under newer Deno/TypeScript versions.
function createClient(url: string, serviceRoleKey: string): SupabaseClient<any, 'public', any> {
  return createSupabaseClient<any, 'public', any>(url, serviceRoleKey)
}

function jsonResponse(payload: JsonRecord, status = 200) {
  return Response.json(payload, { status, headers: corsHeaders })
}

function getBearerToken(req: Request) {
  const authorization = req.headers.get('authorization') ?? ''
  if (!authorization.toLowerCase().startsWith('bearer ')) return ''
  return authorization.slice(7).trim()
}

function isSuperAdmin(context: AdminContext) {
  return context.role === SUPER_ADMIN_ROLE
}

function normalizeStoreOrder<T extends { slug?: string | null }>(items: T[]) {
  return [...items].sort((left, right) => {
    const leftIndex = STORE_SORT_ORDER.indexOf(String(left.slug ?? '').trim())
    const rightIndex = STORE_SORT_ORDER.indexOf(String(right.slug ?? '').trim())
    if (leftIndex !== -1 || rightIndex !== -1) {
      return (leftIndex === -1 ? 999 : leftIndex) - (rightIndex === -1 ? 999 : rightIndex)
    }
    return String(left.slug ?? '').localeCompare(String(right.slug ?? ''))
  })
}

function clampPage(input: unknown, fallback = 1) {
  const value = Number(input)
  if (!Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
}

function clampPageSize(input: unknown, fallback = 20, max = 100) {
  const value = Number(input)
  if (!Number.isFinite(value) || value < 1) return fallback
  return Math.min(max, Math.floor(value))
}

function normalizeNullableString(value: unknown) {
  const text = String(value ?? '').trim()
  return text ? text : null
}

function normalizeNumber(value: unknown) {
  if (value === '' || value === null || value === undefined) return null
  const numberValue = Number(value)
  return Number.isFinite(numberValue) ? numberValue : null
}

function normalizeEmail(value: unknown) {
  const text = String(value ?? '').trim().toLowerCase()
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text) ? text : null
}

function normalizePhone(value: unknown) {
  let text = String(value ?? '').trim()
  if (!text) return null
  text = text.replace(/[^\d+]/g, '')
  if (text.startsWith('+61')) return `0${text.slice(3)}`
  if (text.startsWith('61') && text.length >= 11) return `0${text.slice(2)}`
  return text || null
}

function getCustomerContactKey(email: string | null, phone: string | null) {
  if (email) return `email:${email}`
  if (phone) return `phone:${phone.replace(/\D/g, '')}`
  return `manual:${crypto.randomUUID()}`
}

function normalizeMarketingStatus(value: unknown) {
  const text = String(value ?? '').trim().toUpperCase()
  if (['SUBSCRIBED', 'UNSUBSCRIBED', 'NOT_SET'].includes(text)) return text
  return 'NOT_SET'
}

function normalizeStorageSegment(value: unknown, fallback = 'product') {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return text || fallback
}

function getProductImageStoragePath(value: unknown) {
  const imageUrl = normalizeNullableString(value)
  if (!imageUrl) return null

  try {
    const parsed = new URL(imageUrl)
    const marker = `/storage/v1/object/public/${PRODUCT_IMAGE_BUCKET}/`
    const markerIndex = parsed.pathname.indexOf(marker)
    if (markerIndex < 0) return null
    const storagePath = decodeURIComponent(parsed.pathname.slice(markerIndex + marker.length))
    if (!storagePath || storagePath.startsWith('/') || storagePath.includes('..')) return null
    return storagePath
  } catch {
    return null
  }
}

function slugifyProductValue(value: unknown, fallback = 'product') {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return text || fallback
}

async function ensureUniqueProductSlug(
  supabaseAdmin: ReturnType<typeof createClient>,
  desiredSlug: string,
  excludeId?: number,
) {
  const baseSlug = slugifyProductValue(desiredSlug, 'product')
  let candidate = baseSlug
  let attempt = 1

  while (attempt < 500) {
    let query = supabaseAdmin
      .from('products')
      .select('id')
      .eq('slug', candidate)
      .limit(1)

    if (Number.isFinite(excludeId)) query = query.neq('id', excludeId as number)

    const { data, error } = await query
    if (error) throw error
    if (!data?.length) return candidate

    attempt += 1
    candidate = `${baseSlug}-${attempt}`
  }

  return `${baseSlug}-${crypto.randomUUID().slice(0, 8)}`
}

async function ensureUniqueCategorySlug(
  supabaseAdmin: ReturnType<typeof createClient>,
  desiredSlug: string,
  excludeId?: number,
) {
  const baseSlug = slugifyProductValue(desiredSlug, 'category')
  let candidate = baseSlug
  let attempt = 1

  while (attempt < 500) {
    let query = supabaseAdmin
      .from('categories')
      .select('id')
      .eq('slug', candidate)
      .limit(1)

    if (Number.isFinite(excludeId)) query = query.neq('id', excludeId as number)

    const { data, error } = await query
    if (error) throw error
    if (!data?.length) return candidate

    attempt += 1
    candidate = `${baseSlug}-${attempt}`
  }

  return `${baseSlug}-${crypto.randomUUID().slice(0, 8)}`
}

async function ensureUniqueProductSku(
  supabaseAdmin: ReturnType<typeof createClient>,
  desiredSku: string,
  excludeId?: number,
) {
  const baseSku = String(desiredSku ?? '').trim() || `TM8-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
  let candidate = baseSku
  let attempt = 1

  while (attempt < 500) {
    let query = supabaseAdmin
      .from('products')
      .select('id')
      .eq('sku', candidate)
      .limit(1)

    if (Number.isFinite(excludeId)) query = query.neq('id', excludeId as number)

    const { data, error } = await query
    if (error) throw error
    if (!data?.length) return candidate

    attempt += 1
    candidate = `${baseSku}-${attempt}`
  }

  return `${baseSku}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`
}

function looksLikeCloneSku(value: unknown) {
  return /-COPY(?:-\d+)?$/i.test(String(value ?? '').trim())
}

function defaultProductSku(name: string, model: string | null) {
  return `TM8-${slugifyProductValue(model ?? name, 'product').toUpperCase()}`
}

async function resolveSupplierIdByBrand(
  supabaseAdmin: ReturnType<typeof createClient>,
  brand: string | null,
) {
  const normalizedBrand = String(brand ?? '').trim()
  if (!normalizedBrand) return null

  const { data, error } = await supabaseAdmin
    .from('suppliers')
    .select('id')
    .ilike('name', normalizedBrand)
    .limit(1)
    .maybeSingle()

  if (error) throw error
  return data?.id ?? null
}

async function getWarehouseDispatchStoreId(supabaseAdmin: ReturnType<typeof createClient>) {
  const { data, error } = await supabaseAdmin
    .from('stores')
    .select('id')
    .eq('slug', 'warehouse-dispatch')
    .maybeSingle()

  if (error) throw error
  return data?.id ?? null
}

async function upsertWarehouseInventory(
  supabaseAdmin: ReturnType<typeof createClient>,
  productId: number,
  quantity: number,
  shelfLocation?: string | null,
) {
  const warehouseStoreId = await getWarehouseDispatchStoreId(supabaseAdmin)
  if (!warehouseStoreId) return

  const { error } = await supabaseAdmin
    .from('product_store_inventory')
    .upsert(
      {
        product_id: productId,
        store_id: warehouseStoreId,
        quantity,
        shelf_location: normalizeNullableString(shelfLocation) ?? 'ONLINE',
      },
      { onConflict: 'product_id,store_id' },
    )

  if (error) throw error
}

function buildProductSeoTitle(name: string | null) {
  const normalizedName = String(name ?? '').trim() || 'TECHM8 Product'
  return `${normalizedName} | TECHM8`
}

function buildProductSeoDescription(shortDescription: string | null, name: string | null) {
  return (
    String(shortDescription ?? '').trim() ||
    `${String(name ?? 'This product').trim()} available for online order and warehouse dispatch.`
  )
}

async function getStripeZipStatus(): Promise<StripeZipStatus> {
  const stripeSecretKey = String(Deno.env.get('STRIPE_SECRET_KEY') || '').trim()
  if (!stripeSecretKey) {
    return {
      configured: false,
      available: false,
      preference: null,
      value: null,
      livemode: null,
      error: 'Stripe is not configured.',
    }
  }

  try {
    const response = await fetch('https://api.stripe.com/v1/payment_method_configurations?limit=100', {
      headers: {
        Authorization: `Bearer ${stripeSecretKey}`,
        'Stripe-Version': '2024-09-30.acacia',
      },
      signal: AbortSignal.timeout(8_000),
    })
    const payload = await response.json()
    if (!response.ok) {
      throw new Error(String(payload?.error?.message || 'Stripe payment method settings could not be loaded.'))
    }
    const configurations = Array.isArray(payload?.data) ? payload.data : []
    const configuration = configurations.find((item: JsonRecord) => item.active === true && item.is_default === true)
      ?? configurations.find((item: JsonRecord) => item.active === true)
      ?? configurations[0]
    if (!configuration) throw new Error('No Stripe payment method configuration was found.')
    const zip = configuration.zip && typeof configuration.zip === 'object'
      ? configuration.zip as JsonRecord
      : {}
    const displayPreference = zip.display_preference && typeof zip.display_preference === 'object'
      ? zip.display_preference as JsonRecord
      : {}
    return {
      configured: true,
      available: zip.available === true,
      preference: normalizeNullableString(displayPreference.preference),
      value: normalizeNullableString(displayPreference.value),
      livemode: typeof configuration.livemode === 'boolean' ? configuration.livemode : null,
      error: null,
    }
  } catch (error) {
    return {
      configured: true,
      available: false,
      preference: null,
      value: null,
      livemode: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function normalizeProductDetailHtmlInput(value: unknown) {
  const html = String(value ?? '').trim()
  if (!html) return { value: null, error: null }
  if (/data:image\/[a-z0-9.+-]+;base64,/i.test(html)) {
    return {
      value: null,
      error: 'Product description images must be converted to WebP and uploaded before saving.',
    }
  }
  return { value: html, error: null }
}

function decodeBase64ToBytes(value: unknown) {
  try {
    const base64 = String(value ?? '').replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '')
    if (!base64) return null
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch (_error) {
    return null
  }
}

function isWebpImage(bytes: Uint8Array) {
  return (
    bytes.byteLength >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  )
}

function getBrisbaneDayBounds() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Brisbane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = formatter.formatToParts(new Date())
  const year = parts.find((part) => part.type === 'year')?.value ?? '1970'
  const month = parts.find((part) => part.type === 'month')?.value ?? '01'
  const day = parts.find((part) => part.type === 'day')?.value ?? '01'
  return {
    start: `${year}-${month}-${day}T00:00:00+10:00`,
    end: `${year}-${month}-${day}T23:59:59.999+10:00`,
  }
}

async function getAdminContext(supabaseAdmin: ReturnType<typeof createClient>, req: Request) {
  const bearerToken = getBearerToken(req)
  if (!bearerToken) {
    return { error: jsonResponse({ ok: false, error: 'Missing authorization token.' }, 401), context: null }
  }

  const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(bearerToken)
  if (authError || !authData.user) {
    return { error: jsonResponse({ ok: false, error: 'Admin session is invalid.' }, 401), context: null }
  }

  const authUser = authData.user

  let adminRow: AdminContext | null = null

  const { data: adminById } = await supabaseAdmin
    .from('admin_users')
    .select('id, auth_user_id, email, display_name, role, store_slug, is_active')
    .eq('auth_user_id', authUser.id)
    .maybeSingle()

  adminRow = adminById as AdminContext | null

  if (!adminRow && authUser.email) {
    const emailValue = authUser.email.toLowerCase()
    const { data: adminByEmail } = await supabaseAdmin
      .from('admin_users')
      .select('id, auth_user_id, email, display_name, role, store_slug, is_active')
      .ilike('email', emailValue)
      .maybeSingle()

    if (adminByEmail) {
      adminRow = adminByEmail as AdminContext
      if (!adminRow.auth_user_id) {
        await supabaseAdmin
          .from('admin_users')
          .update({ auth_user_id: authUser.id })
          .eq('id', adminRow.id)
      }
    }
  }

  if (!adminRow || !adminRow.is_active) {
    return { error: jsonResponse({ ok: false, error: 'You do not have admin access.' }, 403), context: null }
  }
  if (adminRow.role !== SUPER_ADMIN_ROLE && !adminRow.store_slug) {
    return { error: jsonResponse({ ok: false, error: 'Your admin account is not assigned to a store.' }, 403), context: null }
  }

  return {
    error: null,
    context: {
      ...adminRow,
      email: authUser.email?.toLowerCase() ?? adminRow.email ?? null,
      display_name:
        adminRow.display_name ||
        String(authUser.user_metadata?.full_name || authUser.user_metadata?.name || authUser.email || 'TECHM8 Admin'),
    } satisfies AdminContext,
  }
}

async function getSharedLists(supabaseAdmin: ReturnType<typeof createClient>) {
  const [{ data: stores }, { data: categories }, { data: posCategories }] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, slug, name, is_active, address_line_1, address_line_2, suburb, state, postcode, phone, email, opening_hours')
      .order('name', { ascending: true }),
    supabaseAdmin
      .from('categories')
      .select('id, slug, name')
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true }),
    supabaseAdmin
      .from('pos_category_taxonomy')
      .select('id, category_name, subcategory_name, category_sort, subcategory_sort')
      .eq('active', true)
      .order('category_sort', { ascending: true })
      .order('subcategory_sort', { ascending: true }),
  ])

  return {
    stores: normalizeStoreOrder((stores ?? []) as Array<{ id: number; slug: string; name: string; is_active: boolean }>),
    categories: (categories ?? []) as Array<{ id: number; slug: string; name: string }>,
    pos_categories: (posCategories ?? []) as Array<{
      id: number
      category_name: string
      subcategory_name: string
      category_sort: number
      subcategory_sort: number
    }>,
  }
}

async function getDashboardData(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext) {
  const { start, end } = getBrisbaneDayBounds()
  const scopedStoreSlug = isSuperAdmin(context) ? null : context.store_slug

  const countQuery = async (
    table: string,
    column = 'id',
    apply?: (query: any) => any,
  ) => {
    let query = supabaseAdmin.from(table).select(column, { count: 'exact', head: true })
    if (scopedStoreSlug && ['orders', 'repair_bookings'].includes(table)) {
      query = query.eq('store_slug', scopedStoreSlug)
    }
    if (apply) {
      query = apply(query)
    }
    const { count } = await query
    return count ?? 0
  }

  const [todayOrdersCount, pendingOrdersCount, todayRepairCount, openRepairCount, lowStockCount] = await Promise.all([
    countQuery('orders', 'id', (query) => query.gte('created_at', start).lte('created_at', end).neq('status', 'abandoned')),
    countQuery('orders', 'id', (query) => query.in('status', ['submitted', 'confirmed', 'packed'])),
    countQuery('repair_bookings', 'id', (query) => query.gte('created_at', start).lte('created_at', end)),
    countQuery('repair_bookings', 'id', (query) => query.in('status', ['new', 'contacted', 'in_progress'])),
    countQuery('products', 'id', (query) => query.lte('stock_quantity', 5).eq('is_visible', true)),
  ])

  let recentOrdersQuery = supabaseAdmin
    .from('orders')
    .select('id, order_code, customer_name, phone, email, store_slug, fulfillment_method, recipient_name, company_name, shipping_phone, shipping_email, address_line_1, address_line_2, suburb, state, postcode, country_code, payment_method_label, payment_status, status, fulfillment_status, subtotal_amount, payment_fee_amount, shipping_fee_amount, total_amount, notes, tracking_number, tracking_url, created_at')
    .neq('status', 'abandoned')
    .order('created_at', { ascending: false })
    .limit(8)

  let recentRepairsQuery = supabaseAdmin
    .from('repair_bookings')
    .select('id, booking_code, customer_name, phone, email, store_slug, device_model, repair_category, brand, issue_description, preferred_date, preferred_time, status, created_at')
    .order('created_at', { ascending: false })
    .limit(8)

  if (scopedStoreSlug) {
    recentOrdersQuery = recentOrdersQuery.eq('store_slug', scopedStoreSlug)
    recentRepairsQuery = recentRepairsQuery.eq('store_slug', scopedStoreSlug)
  }

  const [{ data: recentOrders }, { data: recentRepairs }, { data: lowStockItems }, { data: salesRows }] = await Promise.all([
    recentOrdersQuery,
    recentRepairsQuery,
    supabaseAdmin
      .from('products')
      .select('id, sku, name, stock_quantity, image_url')
      .lte('stock_quantity', 5)
      .eq('is_visible', true)
      .order('stock_quantity', { ascending: true })
      .limit(8),
    (() => {
      let query = supabaseAdmin
        .from('orders')
        .select('total_amount')
        .gte('created_at', start)
        .lte('created_at', end)
        .not('status', 'in', '(cancelled,abandoned)')
      if (scopedStoreSlug) query = query.eq('store_slug', scopedStoreSlug)
      return query
    })(),
  ])

  const salesToday = Number((salesRows ?? []).reduce((sum, row) => sum + (Number((row as { total_amount?: number }).total_amount) || 0), 0).toFixed(2))
  const recentOrderIds = (recentOrders ?? []).map((row) => (row as { id: number }).id)
  const { data: recentOrderItems } = recentOrderIds.length
    ? await supabaseAdmin
        .from('order_items')
        .select('id, order_id, product_name, quantity, image_url, unit_price, line_total')
        .in('order_id', recentOrderIds)
        .order('id', { ascending: true })
    : { data: [] as unknown[] }

  const itemsByOrderId = new Map<number, unknown[]>()
  ;(recentOrderItems ?? []).forEach((item) => {
    const orderId = (item as { order_id: number }).order_id
    const items = itemsByOrderId.get(orderId) ?? []
    items.push(item)
    itemsByOrderId.set(orderId, items)
  })

  return {
    cards: [
      { key: 'today_orders', label: 'Orders today', value: todayOrdersCount, tone: 'primary' },
      { key: 'pending_orders', label: 'Open orders', value: pendingOrdersCount, tone: 'warning' },
      { key: 'today_repairs', label: 'Repair bookings today', value: todayRepairCount, tone: 'primary' },
      { key: 'open_repairs', label: 'Active repairs', value: openRepairCount, tone: 'warning' },
      { key: 'low_stock', label: 'Low stock products', value: lowStockCount, tone: 'danger' },
      { key: 'sales_today', label: 'Sales today', value: salesToday, tone: 'success', money: true },
    ],
    recent_orders: (recentOrders ?? []).map((row) => ({
      ...row,
      items: itemsByOrderId.get((row as { id: number }).id) ?? [],
    })),
    recent_repairs: recentRepairs ?? [],
    low_stock_items: lowStockItems ?? [],
  }
}

async function listOrders(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, filters: JsonRecord) {
  const page = clampPage(filters.page, 1)
  const pageSize = clampPageSize(filters.page_size, 20, 100)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const scopedStoreSlug = isSuperAdmin(context) ? normalizeNullableString(filters.store_slug) : context.store_slug
  const search = String(filters.search ?? '').trim()

  let query = supabaseAdmin
    .from('orders')
    .select('id, order_code, customer_name, phone, email, store_slug, fulfillment_method, payment_method_code, payment_method_label, payment_status, status, fulfillment_status, subtotal_amount, discount_amount, payment_fee_amount, shipping_fee_amount, total_amount, amount_paid, amount_refunded, gst_amount, invoice_number, confirmation_number, notes, tracking_number, tracking_url, created_at, updated_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(from, to)

  if (scopedStoreSlug) query = query.eq('store_slug', scopedStoreSlug)
  const status = normalizeNullableString(filters.status)
  if (status) query = query.eq('status', status)
  const paymentStatus = normalizeNullableString(filters.payment_status)
  if (paymentStatus) query = query.eq('payment_status', paymentStatus)
  const fulfillmentStatus = normalizeNullableString(filters.fulfillment_status)
  if (fulfillmentStatus) query = query.eq('fulfillment_status', fulfillmentStatus)
  if (search) {
    const safe = search.replace(/[%*,]/g, ' ').trim()
    query = query.or(`order_code.ilike.%${safe}%,customer_name.ilike.%${safe}%,email.ilike.%${safe}%,phone.ilike.%${safe}%`)
  }

  const { data: orders, error, count } = await query
  if (error) throw error

  const orderIds = (orders ?? []).map((order) => (order as { id: number }).id)
  const { data: orderItems } = orderIds.length
    ? await supabaseAdmin
        .from('order_items')
        .select('id, order_id, product_name, quantity, image_url, unit_price, line_total')
        .in('order_id', orderIds)
        .order('id', { ascending: true })
    : { data: [] }

  const itemsByOrderId = new Map<number, unknown[]>()
  ;(orderItems ?? []).forEach((item) => {
    const orderId = (item as { order_id: number }).order_id
    const items = itemsByOrderId.get(orderId) ?? []
    items.push(item)
    itemsByOrderId.set(orderId, items)
  })

  return {
    rows: (orders ?? []).map((order) => ({
      ...order,
      items: itemsByOrderId.get((order as { id: number }).id) ?? [],
    })),
    page,
    page_size: pageSize,
    total: count ?? 0,
  }
}

async function loadAdminOrder(
  supabaseAdmin: ReturnType<typeof createClient>,
  context: AdminContext,
  orderId: number,
) {
  const { data: order, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .maybeSingle()
  if (error || !order) return { error: jsonResponse({ ok: false, error: 'Order was not found.' }, 404), order: null }
  if (!isSuperAdmin(context) && order.store_slug !== context.store_slug) {
    return { error: jsonResponse({ ok: false, error: 'You can only access orders from your own store.' }, 403), order: null }
  }
  return { error: null, order }
}

async function getOrderDetailPayload(
  supabaseAdmin: ReturnType<typeof createClient>,
  context: AdminContext,
  orderId: number,
) {
  const access = await loadAdminOrder(supabaseAdmin, context, orderId)
  if (access.error || !access.order) return { error: access.error, payload: null }
  const order = access.order
  const [itemsResult, storeResult, eventsResult, notificationsResult, documentsResult, refundsResult, shipmentsResult] = await Promise.all([
    supabaseAdmin.from('order_items').select('*').eq('order_id', orderId).order('id', { ascending: true }),
    supabaseAdmin.from('stores').select('id, slug, name, email, phone, address_line_1, address_line_2, suburb, state, postcode').eq('slug', order.store_slug).maybeSingle(),
    supabaseAdmin.from('order_events').select('*').eq('order_id', orderId).order('created_at', { ascending: false }),
    supabaseAdmin.from('order_notifications').select('id, event_key, recipient_role, recipient_email, subject, provider, provider_message_id, status, attempt_count, last_error, sent_at, created_at, updated_at').eq('order_id', orderId).order('created_at', { ascending: false }),
    supabaseAdmin.from('order_documents').select('*').eq('order_id', orderId).order('created_at', { ascending: false }),
    supabaseAdmin.from('order_refunds').select('*').eq('order_id', orderId).order('created_at', { ascending: false }),
    supabaseAdmin.from('shipments').select('*').eq('order_id', orderId).order('created_at', { ascending: false }),
  ])
  const firstError = [
    itemsResult.error,
    storeResult.error,
    eventsResult.error,
    notificationsResult.error,
    documentsResult.error,
    refundsResult.error,
    shipmentsResult.error,
  ].find(Boolean)
  if (firstError) throw firstError

  const documents = await Promise.all((documentsResult.data ?? []).map(async (document: JsonRecord) => {
    if (document.status !== 'ready' || !document.storage_path) return { ...document, signed_url: null }
    try {
      const signedUrl = await createOrderDocumentSignedUrl(supabaseAdmin, document, 900)
      return { ...document, signed_url: signedUrl }
    } catch {
      return { ...document, signed_url: null }
    }
  }))

  return {
    error: null,
    payload: {
      order: {
        ...order,
        items: itemsResult.data ?? [],
      },
      store: storeResult.data ?? null,
      events: eventsResult.data ?? [],
      notifications: notificationsResult.data ?? [],
      documents,
      refunds: refundsResult.data ?? [],
      shipments: shipmentsResult.data ?? [],
      capabilities: {
        can_edit: ORDER_EDIT_ROLES.has(context.role),
        can_refund: ORDER_REFUND_ROLES.has(context.role),
      },
    },
  }
}

async function getOrderDetail(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  const orderId = Number(body.id)
  if (!Number.isFinite(orderId)) return jsonResponse({ ok: false, error: 'Order id is missing.' }, 422)
  const result = await getOrderDetailPayload(supabaseAdmin, context, orderId)
  if (result.error || !result.payload) return result.error!
  return jsonResponse({ ok: true, ...result.payload })
}

async function getPaymentSettings(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext) {
  if (!isSuperAdmin(context)) {
    return jsonResponse({ ok: false, error: 'Only super admins can manage payment methods.' }, 403)
  }
  const { data: profiles, error } = await supabaseAdmin
    .from('payment_fee_profiles')
    .select('id, code, label, provider, fee_type, percentage, fixed_amount, is_enabled, notes, updated_at')
    .in('code', ['zip', 'paypal'])
  if (error) throw error
  const zipProfile = (profiles ?? []).find((profile) => profile.code === 'zip')
  const paypalProfile = (profiles ?? []).find((profile) => profile.code === 'paypal')
  if (!zipProfile) return jsonResponse({ ok: false, error: 'The Zip payment profile was not found.' }, 404)
  const stripeZipStatus = zipProfile.provider === 'stripe' ? await getStripeZipStatus() : null
  return jsonResponse({
    ok: true,
    zip: {
      ...zipProfile,
      stripe_managed: zipProfile.provider === 'stripe',
      stripe_configured: stripeZipStatus?.configured ?? false,
      stripe_available: stripeZipStatus?.available ?? false,
      stripe_preference: stripeZipStatus?.preference ?? null,
      stripe_value: stripeZipStatus?.value ?? null,
      stripe_livemode: stripeZipStatus?.livemode ?? null,
      stripe_configuration_error: stripeZipStatus?.error ?? null,
    },
    paypal: paypalProfile
      ? {
          ...paypalProfile,
          environment: String(Deno.env.get('PAYPAL_ENVIRONMENT') || 'sandbox').trim().toLowerCase(),
          credentials_configured: Boolean(
            String(Deno.env.get('PAYPAL_CLIENT_ID') || '').trim() &&
            String(Deno.env.get('PAYPAL_CLIENT_SECRET') || '').trim()
          ),
          webhook_configured: Boolean(String(Deno.env.get('PAYPAL_WEBHOOK_ID') || '').trim()),
        }
      : null,
  })
}

async function updatePaymentSettings(
  supabaseAdmin: ReturnType<typeof createClient>,
  context: AdminContext,
  body: JsonRecord,
) {
  if (!isSuperAdmin(context)) {
    return jsonResponse({ ok: false, error: 'Only super admins can manage payment methods.' }, 403)
  }
  const code = String(body.code || '').trim()
  if (!['zip', 'paypal'].includes(code) || typeof body.is_enabled !== 'boolean') {
    return jsonResponse({ ok: false, error: 'A valid payment setting is required.' }, 422)
  }
  if (code === 'paypal') {
    const environment = String(Deno.env.get('PAYPAL_ENVIRONMENT') || 'sandbox').trim().toLowerCase()
    const credentialsConfigured = Boolean(
      String(Deno.env.get('PAYPAL_CLIENT_ID') || '').trim() &&
      String(Deno.env.get('PAYPAL_CLIENT_SECRET') || '').trim()
    )
    const webhookConfigured = Boolean(String(Deno.env.get('PAYPAL_WEBHOOK_ID') || '').trim())
    if (body.is_enabled) {
      if (!credentialsConfigured) {
        return jsonResponse({ ok: false, error: 'PayPal API credentials are not configured.' }, 409)
      }
      if (!webhookConfigured) {
        return jsonResponse({ ok: false, error: 'PayPal webhook verification is not configured.' }, 409)
      }
      if (!['sandbox', 'production'].includes(environment)) {
        return jsonResponse({ ok: false, error: 'The PayPal environment is invalid.' }, 409)
      }
      if (body.confirmation !== 'PAYPAL_CONFIGURATION_VERIFIED') {
        return jsonResponse({ ok: false, error: 'Confirm PayPal checkout and refund testing before enabling checkout.' }, 409)
      }
    }
    const { data, error } = await supabaseAdmin
      .from('payment_fee_profiles')
      .update({
        is_enabled: body.is_enabled,
        provider: 'paypal',
        fee_type: 'none',
        percentage: 0,
        fixed_amount: 0,
      })
      .eq('code', 'paypal')
      .select('id, code, label, provider, fee_type, percentage, fixed_amount, is_enabled, notes, updated_at')
      .single()
    if (error) throw error
    return jsonResponse({
      ok: true,
      paypal: { ...data, environment, credentials_configured: credentialsConfigured, webhook_configured: webhookConfigured },
    })
  }
  let stripeZipStatus: StripeZipStatus | null = null
  if (body.is_enabled) {
    stripeZipStatus = await getStripeZipStatus()
    if (!stripeZipStatus.available || stripeZipStatus.value !== 'on') {
      return jsonResponse({
        ok: false,
        error: stripeZipStatus.error
          ? `Stripe Zip availability could not be verified: ${stripeZipStatus.error}`
          : 'Stripe has not made Zip available for this account yet. Keep Zip disabled and contact Stripe to request eligibility.',
      }, 409)
    }
    if (body.confirmation !== 'ZIP_STRIPE_CONFIGURATION_VERIFIED') {
      return jsonResponse({
        ok: false,
        error: 'Confirm the Stripe Zip checkout and refund configuration before enabling checkout.',
      }, 409)
    }
  }
  const { data, error } = await supabaseAdmin
    .from('payment_fee_profiles')
    .update({
      is_enabled: body.is_enabled,
      label: 'Zip',
      provider: 'stripe',
      fee_type: 'combined',
      percentage: 5.49,
      fixed_amount: 0.30,
      notes: 'Stripe-managed Zip checkout. Customer fee mirrors the standard AU Zip rate: 5.49% + A$0.30.',
    })
    .eq('code', 'zip')
    .select('id, code, label, provider, fee_type, percentage, fixed_amount, is_enabled, notes, updated_at')
    .single()
  if (error) throw error
  return jsonResponse({
    ok: true,
    zip: {
      ...data,
      stripe_managed: data.provider === 'stripe',
      stripe_configured: stripeZipStatus?.configured ?? true,
      stripe_available: stripeZipStatus?.available ?? false,
      stripe_preference: stripeZipStatus?.preference ?? null,
      stripe_value: stripeZipStatus?.value ?? null,
      stripe_livemode: stripeZipStatus?.livemode ?? null,
      stripe_configuration_error: stripeZipStatus?.error ?? null,
    },
  })
}

async function updateOrder(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!ORDER_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'You do not have permission to edit orders.' }, 403)
  }

  const orderId = Number(body.id)
  if (!Number.isFinite(orderId)) {
    return jsonResponse({ ok: false, error: 'Order id is missing.' }, 422)
  }

  const access = await loadAdminOrder(supabaseAdmin, context, orderId)
  if (access.error || !access.order) return access.error!
  const order = access.order

  const trackingInputProvided = Object.prototype.hasOwnProperty.call(body, 'tracking_number')
  const trackingNumber = trackingInputProvided
    ? normalizeAustraliaPostTrackingNumber(body.tracking_number)
    : normalizeAustraliaPostTrackingNumber(order.tracking_number)
  if (trackingNumber && !isValidAustraliaPostTrackingNumber(trackingNumber)) {
    return jsonResponse({
      ok: false,
      error: 'Enter a valid Australia Post tracking number using 8 to 40 letters and numbers.',
    }, 422)
  }
  if (order.fulfillment_method === 'shipping' && trackingNumber && !['paid', 'partially_refunded'].includes(order.payment_status)) {
    return jsonResponse({ ok: false, error: 'Confirm payment before saving dispatch tracking.' }, 409)
  }

  const trackingUrl = trackingNumber ? buildAustraliaPostTrackingUrl(trackingNumber) : ''
  const shouldProcessShipment = order.fulfillment_method === 'shipping' && Boolean(trackingNumber)
  const shouldMarkShipped = shouldProcessShipment
    && (order.fulfillment_status !== 'shipped' || order.status !== 'shipped')

  const patch = {
    notes: body.notes === '' ? null : normalizeNullableString(body.notes),
    ...(trackingInputProvided ? {
      tracking_number: trackingNumber || null,
      tracking_url: trackingUrl || null,
    } : {}),
    ...(shouldMarkShipped ? {
      fulfillment_status: 'shipped',
      status: 'shipped',
    } : {}),
  }

  const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update(cleanPatch)
    .eq('id', orderId)
    .select('id, order_code, status, fulfillment_status, notes, tracking_number, tracking_url, updated_at')
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: 'Order could not be updated.' }, 500)
  }

  const actor = { type: 'admin' as const, identifier: context.email || String(context.id) }
  if (shouldMarkShipped) {
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: `order_shipped:${trackingNumber}`,
      eventType: 'order_shipped',
      title: 'Order shipped',
      description: `Australia Post tracking number: ${trackingNumber}`,
      actor,
      data: { tracking_number: trackingNumber, tracking_url: trackingUrl },
    })
  } else {
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: `order_details_updated:${crypto.randomUUID()}`,
      eventType: 'order_details_updated',
      title: 'Order details updated',
      description: 'Internal notes or tracking details were updated.',
      actor,
      data: cleanPatch,
    })
  }

  let shipment: JsonRecord | null = null
  if (shouldProcessShipment) {
    const notification = await notifyOrderEvent(supabaseAdmin, orderId, 'shipped', {
      sourceRef: `auspost:${trackingNumber}`,
      recipientRoles: ['customer'],
    })
    const emailResult = notification.results[0] as JsonRecord | undefined
    shipment = {
      tracking_number: trackingNumber,
      tracking_url: trackingUrl,
      status_updated: shouldMarkShipped,
      email_sent: Boolean(emailResult?.sent),
      email_skipped: Boolean(emailResult?.skipped),
      email_error: emailResult?.sent
        ? null
        : String(emailResult?.reason || (notification.results.length ? 'The customer email could not be sent.' : 'The order has no valid customer email address.')),
    }
  }

  return jsonResponse({ ok: true, row: data, shipment })
}

function refundStatus(value: unknown) {
  const status = String(value ?? '').trim()
  if (status === 'succeeded') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (status === 'canceled') return 'cancelled'
  return 'pending'
}

function paypalRefundStatus(value: unknown) {
  const status = String(value ?? '').trim().toUpperCase()
  if (status === 'COMPLETED') return 'succeeded'
  if (status === 'FAILED') return 'failed'
  if (status === 'CANCELLED') return 'cancelled'
  return 'pending'
}

async function runOrderAction(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!ORDER_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'You do not have permission to process orders.' }, 403)
  }
  const orderId = Number(body.id)
  const actionType = String(body.action_type ?? '').trim()
  if (!Number.isFinite(orderId) || !actionType) {
    return jsonResponse({ ok: false, error: 'Order id and action are required.' }, 422)
  }
  const access = await loadAdminOrder(supabaseAdmin, context, orderId)
  if (access.error || !access.order) return access.error!
  const order = access.order
  if (order.status === 'abandoned' || order.payment_status === 'expired') {
    return jsonResponse({
      ok: false,
      error: 'This checkout expired before payment and is not an active order. No order action is available.',
    }, 409)
  }
  const actor = { type: 'admin' as const, identifier: context.email || String(context.id) }
  const now = new Date().toISOString()

  if (actionType === 'mark_paid') {
    if (order.payment_method_code !== 'pay_in_store') {
      return jsonResponse({ ok: false, error: 'Online payments must be confirmed by their payment provider.' }, 409)
    }
    if (order.payment_status === 'paid') {
      return jsonResponse({ ok: false, error: 'This order is already marked paid.' }, 409)
    }
    await finalizePaidOrder(supabaseAdmin, orderId, actor, { method: 'pay_in_store' })
  } else if (actionType === 'ready_for_pickup') {
    if (order.fulfillment_method !== 'pickup') {
      return jsonResponse({ ok: false, error: 'Only pickup orders can be marked ready for pickup.' }, 409)
    }
    if (!['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'Confirm payment before marking the order ready.' }, 409)
    }
    const { error } = await supabaseAdmin
      .from('orders')
      .update({ fulfillment_status: 'ready_for_pickup', status: 'confirmed' })
      .eq('id', orderId)
    if (error) throw error
    await ensureOrderDocument(supabaseAdmin, orderId, 'pickup_label')
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: 'ready_for_pickup',
      eventType: 'ready_for_pickup',
      title: 'Ready for pickup',
      description: 'The store marked the order ready for collection.',
      actor,
    })
    await notifyOrderEvent(supabaseAdmin, orderId, 'ready_for_pickup')
  } else if (actionType === 'mark_packed') {
    if (!['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'Confirm payment before packing the order.' }, 409)
    }
    const { error } = await supabaseAdmin
      .from('orders')
      .update({ fulfillment_status: 'packed', status: 'packed' })
      .eq('id', orderId)
    if (error) throw error
    await ensureOrderDocument(supabaseAdmin, orderId, 'packing_slip')
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: 'order_packed',
      eventType: 'order_packed',
      title: 'Order packed',
      description: 'The order was marked packed.',
      actor,
    })
  } else if (actionType === 'create_documents') {
    if (!['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'Confirm payment before generating fulfilment documents.' }, 409)
    }
    await ensureOrderDocument(supabaseAdmin, orderId, 'packing_slip')
    await ensureOrderDocument(
      supabaseAdmin,
      orderId,
      order.fulfillment_method === 'shipping' ? 'shipping_label' : 'pickup_label',
    )
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: `documents_generated:${crypto.randomUUID()}`,
      eventType: 'documents_generated',
      title: 'Fulfilment documents generated',
      description: 'Packing slip and label were prepared.',
      actor,
    })
  } else if (actionType === 'mark_shipped') {
    if (order.fulfillment_method !== 'shipping') {
      return jsonResponse({ ok: false, error: 'Only shipping orders can be marked shipped.' }, 409)
    }
    if (!['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'Confirm payment before shipping the order.' }, 409)
    }
    const trackingNumber = normalizeAustraliaPostTrackingNumber(body.tracking_number || order.tracking_number)
    if (!trackingNumber) {
      return jsonResponse({ ok: false, error: 'Tracking number is required before marking the order shipped.' }, 422)
    }
    if (!isValidAustraliaPostTrackingNumber(trackingNumber)) {
      return jsonResponse({
        ok: false,
        error: 'Enter a valid Australia Post tracking number using 8 to 40 letters and numbers.',
      }, 422)
    }
    const trackingUrl = buildAustraliaPostTrackingUrl(trackingNumber)
    const { error } = await supabaseAdmin
      .from('orders')
      .update({
        fulfillment_status: 'shipped',
        status: 'shipped',
        tracking_number: trackingNumber,
        tracking_url: trackingUrl,
      })
      .eq('id', orderId)
    if (error) throw error
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: `order_shipped:${trackingNumber}`,
      eventType: 'order_shipped',
      title: 'Order shipped',
      description: `Tracking number: ${trackingNumber}`,
      actor,
      data: { tracking_number: trackingNumber, tracking_url: trackingUrl },
    })
    await notifyOrderEvent(supabaseAdmin, orderId, 'shipped', {
      sourceRef: `auspost:${trackingNumber}`,
      recipientRoles: ['customer'],
    })
  } else if (actionType === 'cancel') {
    const outstandingPaidAmount = Number(order.amount_paid || 0) - Number(order.amount_refunded || 0)
    if (outstandingPaidAmount > 0.005 || ['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'This order has a captured payment. Use Refund instead of Cancel.' }, 409)
    }
    if (order.stripe_checkout_session_id && order.payment_status === 'pending') {
      const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY') ?? ''
      if (!stripeSecretKey) return jsonResponse({ ok: false, error: 'Stripe is not configured.' }, 500)
      const stripe = new Stripe(stripeSecretKey, { apiVersion: '2024-06-20' })
      const session = await stripe.checkout.sessions.retrieve(order.stripe_checkout_session_id)
      if (session.status === 'complete') {
        return jsonResponse({ ok: false, error: 'Stripe reports this checkout as complete. Refresh payment status before cancelling.' }, 409)
      }
      if (session.status === 'open') await stripe.checkout.sessions.expire(session.id)
    }
    if (order.paypal_order_id && order.payment_status === 'pending') {
      const paypalOrder = await paypalRequest<JsonRecord>(`/v2/checkout/orders/${encodeURIComponent(order.paypal_order_id)}`)
      const paypalStatus = String(paypalOrder.status || '').trim().toUpperCase()
      if (paypalStatus === 'COMPLETED') {
        return jsonResponse({ ok: false, error: 'PayPal reports this order as completed. Refresh payment status before cancelling.' }, 409)
      }
    }
    const reason = normalizeNullableString(body.reason) || 'Cancelled by TECHM8.'
    const { error } = await supabaseAdmin
      .from('orders')
      .update({
        status: 'cancelled',
        fulfillment_status: 'cancelled',
        payment_status: order.payment_status === 'pending' ? 'failed' : order.payment_status,
        cancelled_at: now,
        cancel_reason: reason,
      })
      .eq('id', orderId)
    if (error) throw error
    await recordOrderEvent(supabaseAdmin, orderId, {
      eventKey: `order_cancelled:${crypto.randomUUID()}`,
      eventType: 'order_cancelled',
      title: 'Order cancelled',
      description: reason,
      actor,
    })
    await notifyOrderEvent(supabaseAdmin, orderId, 'cancelled')
  } else if (actionType === 'refund') {
    if (!ORDER_REFUND_ROLES.has(context.role)) {
      return jsonResponse({ ok: false, error: 'Only super admins and store managers can issue refunds.' }, 403)
    }
    if (!['paid', 'partially_refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'Only paid orders can be refunded.' }, 409)
    }
    const remaining = Number((Number(order.total_amount || 0) - Number(order.amount_refunded || 0)).toFixed(2))
    const requestedAmount = normalizeNumber(body.amount)
    const amount = requestedAmount === null ? remaining : Number(requestedAmount.toFixed(2))
    if (amount <= 0 || amount > remaining + 0.005) {
      return jsonResponse({ ok: false, error: `Refund amount must be between $0.01 and $${remaining.toFixed(2)}.` }, 422)
    }
    const reason = normalizeNullableString(body.reason) || 'Customer refund requested.'
    const manualRefund = order.payment_method_code === 'pay_in_store'
    const zipRefund = order.payment_method_code === 'zip'
      && Boolean(order.zip_charge_id)
      && !order.stripe_payment_intent_id
    const paypalRefund = order.payment_method_code === 'paypal'
    const refundProvider = manualRefund ? 'manual' : zipRefund ? 'zip' : paypalRefund ? 'paypal' : 'stripe'
    if (zipRefund || paypalRefund) {
      const providerLabel = zipRefund ? 'Zip' : 'PayPal'
      const { data: pendingProviderRefund, error: pendingProviderRefundError } = await supabaseAdmin
        .from('order_refunds')
        .select('id, amount, created_at')
        .eq('order_id', orderId)
        .eq('provider', refundProvider)
        .eq('status', 'pending')
        .maybeSingle()
      if (pendingProviderRefundError) throw pendingProviderRefundError
      if (pendingProviderRefund) {
        return jsonResponse({
          ok: false,
          error: `A ${providerLabel} refund is already awaiting provider reconciliation. Do not submit another refund.`,
        }, 409)
      }
    }
    const { data: refundRow, error: refundInsertError } = await supabaseAdmin
      .from('order_refunds')
      .insert({
        order_id: orderId,
        amount,
        currency: order.currency || 'AUD',
        reason,
        provider: refundProvider,
        status: manualRefund ? 'succeeded' : 'pending',
        requested_by: actor.identifier,
        processed_at: manualRefund ? now : null,
      })
      .select('*')
      .single()
    if (refundInsertError?.code === '23505' && (zipRefund || paypalRefund)) {
      return jsonResponse({
        ok: false,
        error: `A ${zipRefund ? 'Zip' : 'PayPal'} refund is already awaiting provider reconciliation. Do not submit another refund.`,
      }, 409)
    }
    if (refundInsertError || !refundRow) throw refundInsertError ?? new Error('Refund could not be recorded.')

    if (manualRefund) {
      await applySucceededRefund(supabaseAdmin, orderId, refundRow, actor)
    } else if (zipRefund) {
      if (!order.zip_charge_id) {
        await supabaseAdmin
          .from('order_refunds')
          .update({ status: 'failed', processed_at: now, provider_response: { error: 'Missing Zip charge id.' } })
          .eq('id', refundRow.id)
        return jsonResponse({ ok: false, error: 'The Zip charge id is missing for this order.' }, 409)
      }
      let providerConfirmed = false
      let confirmedZipRefundId = ''
      let confirmedZipRefundState: unknown = null
      try {
        const zipRefundResult = await zipRequest<JsonRecord>('/refunds', {
          method: 'POST',
          idempotencyKey: `techm8-order-${orderId}-zip-refund-${refundRow.id}`,
          body: {
            charge_id: order.zip_charge_id,
            reason,
            amount,
          },
        })
        const zipRefundId = String(zipRefundResult.id ?? '').trim()
        if (!zipRefundId) throw new Error('Zip did not return a refund identifier.')
        providerConfirmed = true
        confirmedZipRefundId = zipRefundId
        confirmedZipRefundState = zipRefundResult.state ?? zipRefundResult.status ?? 'succeeded'
        const { data: savedRefund, error: refundUpdateError } = await supabaseAdmin
          .from('order_refunds')
          .update({
            provider: 'zip',
            zip_refund_id: zipRefundId,
            status: 'succeeded',
            processed_at: now,
            provider_response: {
              charge_id: order.zip_charge_id,
              state: confirmedZipRefundState,
            },
          })
          .eq('id', refundRow.id)
          .select('*')
          .single()
        if (refundUpdateError) throw refundUpdateError
        await applySucceededRefund(supabaseAdmin, orderId, savedRefund, actor)
      } catch (refundError) {
        const message = refundError instanceof Error ? refundError.message : String(refundError)
        if (providerConfirmed) {
          await supabaseAdmin
            .from('order_refunds')
            .update({
              provider: 'zip',
              zip_refund_id: confirmedZipRefundId,
              status: 'succeeded',
              processed_at: now,
              provider_response: {
                charge_id: order.zip_charge_id,
                state: confirmedZipRefundState,
                local_reconciliation_required: true,
                error: message,
              },
            })
            .eq('id', refundRow.id)
          await recordOrderEvent(supabaseAdmin, orderId, {
            eventKey: `zip_refund_reconciliation:${refundRow.id}`,
            eventType: 'refund_attention_required',
            title: 'Zip refund requires local reconciliation',
            description: 'Zip confirmed the refund, but the local order totals or documents did not finish updating.',
            actor,
            data: { refund_id: refundRow.id, zip_refund_id: confirmedZipRefundId, error: message },
          })
          return jsonResponse({
            ok: false,
            error: 'Zip confirmed the refund, but the order needs local reconciliation. Do not submit another refund.',
          }, 409)
        }

        const providerResponsePending = isTransientZipError(refundError)
        await supabaseAdmin
          .from('order_refunds')
          .update({
            status: providerResponsePending ? 'pending' : 'failed',
            processed_at: providerResponsePending ? null : now,
            provider_response: {
              error: message,
              reconciliation_required: providerResponsePending,
              idempotency_key: `techm8-order-${orderId}-zip-refund-${refundRow.id}`,
            },
          })
          .eq('id', refundRow.id)
        if (providerResponsePending) {
          await recordOrderEvent(supabaseAdmin, orderId, {
            eventKey: `zip_refund_pending:${refundRow.id}`,
            eventType: 'refund_attention_required',
            title: 'Zip refund response pending',
            description: 'The provider response was not confirmed after the retry window. Do not submit another refund until it is reconciled.',
            actor,
            data: { refund_id: refundRow.id, error: message },
          })
          return jsonResponse({
            ok: false,
            error: 'The Zip refund response is still pending. Do not submit another refund; reconcile this refund in Zip Merchant Centre first.',
          }, 409)
        }
        throw refundError
      }
    } else if (paypalRefund) {
      if (!order.paypal_capture_id) {
        await supabaseAdmin
          .from('order_refunds')
          .update({ status: 'failed', processed_at: now, provider_response: { error: 'Missing PayPal capture id.' } })
          .eq('id', refundRow.id)
        return jsonResponse({ ok: false, error: 'The PayPal transaction id is missing for this order.' }, 409)
      }

      let providerConfirmed = false
      let confirmedPayPalRefundId = ''
      let confirmedPayPalStatus = 'pending'
      try {
        const paypalRefundResult = await paypalRequest<JsonRecord>(
          `/v2/payments/captures/${encodeURIComponent(order.paypal_capture_id)}/refund`,
          {
            method: 'POST',
            idempotencyKey: `techm8-order-${orderId}-paypal-refund-${refundRow.id}`,
            body: {
              amount: { value: amount.toFixed(2), currency_code: String(order.currency || 'AUD').toUpperCase() },
              note_to_payer: reason.slice(0, 255),
            },
          },
        )
        const paypalRefundId = String(paypalRefundResult.id || '').trim()
        if (!paypalRefundId) throw new Error('PayPal did not return a refund identifier.')
        providerConfirmed = true
        confirmedPayPalRefundId = paypalRefundId
        confirmedPayPalStatus = paypalRefundStatus(paypalRefundResult.status)

        const { data: savedRefund, error: refundUpdateError } = await supabaseAdmin
          .from('order_refunds')
          .update({
            provider: 'paypal',
            paypal_refund_id: paypalRefundId,
            status: confirmedPayPalStatus,
            processed_at: ['succeeded', 'failed', 'cancelled'].includes(confirmedPayPalStatus) ? now : null,
            provider_response: paypalRefundResult,
          })
          .eq('id', refundRow.id)
          .select('*')
          .single()
        if (refundUpdateError) throw refundUpdateError
        if (confirmedPayPalStatus === 'succeeded') {
          await applySucceededRefund(supabaseAdmin, orderId, savedRefund, actor)
        }
      } catch (refundError) {
        const message = refundError instanceof Error ? refundError.message : String(refundError)
        if (providerConfirmed) {
          await supabaseAdmin
            .from('order_refunds')
            .update({
              provider: 'paypal',
              paypal_refund_id: confirmedPayPalRefundId,
              status: confirmedPayPalStatus,
              processed_at: ['succeeded', 'failed', 'cancelled'].includes(confirmedPayPalStatus) ? now : null,
              provider_response: {
                capture_id: order.paypal_capture_id,
                local_reconciliation_required: true,
                error: message,
              },
            })
            .eq('id', refundRow.id)
          await recordOrderEvent(supabaseAdmin, orderId, {
            eventKey: `paypal_refund_reconciliation:${refundRow.id}`,
            eventType: 'refund_attention_required',
            title: 'PayPal refund requires local reconciliation',
            description: 'PayPal accepted the refund, but the local order totals or documents did not finish updating.',
            actor,
            data: { refund_id: refundRow.id, paypal_refund_id: confirmedPayPalRefundId, error: message },
          })
          return jsonResponse({
            ok: false,
            error: 'PayPal accepted the refund, but the order needs local reconciliation. Do not submit another refund.',
          }, 409)
        }

        const providerResponsePending = isTransientPayPalError(refundError)
        await supabaseAdmin
          .from('order_refunds')
          .update({
            status: providerResponsePending ? 'pending' : 'failed',
            processed_at: providerResponsePending ? null : now,
            provider_response: {
              error: message,
              reconciliation_required: providerResponsePending,
              idempotency_key: `techm8-order-${orderId}-paypal-refund-${refundRow.id}`,
            },
          })
          .eq('id', refundRow.id)
        if (providerResponsePending) {
          await recordOrderEvent(supabaseAdmin, orderId, {
            eventKey: `paypal_refund_pending:${refundRow.id}`,
            eventType: 'refund_attention_required',
            title: 'PayPal refund response pending',
            description: 'The provider response was not confirmed. Do not submit another refund until it is reconciled.',
            actor,
            data: { refund_id: refundRow.id, error: message },
          })
          return jsonResponse({
            ok: false,
            error: 'The PayPal refund response is still pending. Do not submit another refund; reconcile this refund in PayPal first.',
          }, 409)
        }
        throw refundError
      }
    } else {
      if (!order.stripe_payment_intent_id) {
        await supabaseAdmin.from('order_refunds').update({ status: 'failed', processed_at: now, provider_response: { error: 'Missing Stripe PaymentIntent.' } }).eq('id', refundRow.id)
        return jsonResponse({ ok: false, error: 'Stripe PaymentIntent is missing for this order.' }, 409)
      }
      const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY') ?? ''
      if (!stripeSecretKey) return jsonResponse({ ok: false, error: 'Stripe is not configured.' }, 500)
      const stripe = new Stripe(stripeSecretKey, { apiVersion: '2024-06-20' })
      try {
        const stripeRefund = await stripe.refunds.create({
          payment_intent: order.stripe_payment_intent_id,
          amount: Math.round(amount * 100),
          reason: 'requested_by_customer',
          metadata: {
            order_id: String(orderId),
            order_code: order.order_code,
            techm8_refund_id: String(refundRow.id),
            requested_by: actor.identifier,
            reason,
          },
        }, { idempotencyKey: `techm8-order-${orderId}-refund-${refundRow.id}` })
        const status = refundStatus(stripeRefund.status)
        const { data: savedRefund, error: refundUpdateError } = await supabaseAdmin
          .from('order_refunds')
          .update({
            stripe_refund_id: stripeRefund.id,
            status,
            processed_at: ['succeeded', 'failed'].includes(status) ? now : null,
            provider_response: {
              payment_intent: order.stripe_payment_intent_id,
              charge: typeof stripeRefund.charge === 'string' ? stripeRefund.charge : stripeRefund.charge?.id ?? null,
              failure_reason: stripeRefund.failure_reason ?? null,
            },
          })
          .eq('id', refundRow.id)
          .select('*')
          .single()
        if (refundUpdateError) throw refundUpdateError
        if (status === 'succeeded') await applySucceededRefund(supabaseAdmin, orderId, savedRefund, actor)
      } catch (refundError) {
        await supabaseAdmin
          .from('order_refunds')
          .update({
            status: 'failed',
            processed_at: now,
            provider_response: { error: refundError instanceof Error ? refundError.message : String(refundError) },
          })
          .eq('id', refundRow.id)
        throw refundError
      }
    }
  } else if (actionType === 'resend_confirmation') {
    await notifyOrderEvent(supabaseAdmin, orderId, 'order_submitted', { resendToken: crypto.randomUUID() })
  } else if (actionType === 'resend_invoice') {
    if (!['paid', 'partially_refunded', 'refunded'].includes(order.payment_status)) {
      return jsonResponse({ ok: false, error: 'The invoice is available after payment is confirmed.' }, 409)
    }
    await notifyOrderEvent(supabaseAdmin, orderId, 'payment_confirmed', { resendToken: crypto.randomUUID() })
  } else {
    return jsonResponse({ ok: false, error: 'Unsupported order action.' }, 422)
  }

  const detail = await getOrderDetailPayload(supabaseAdmin, context, orderId)
  if (detail.error || !detail.payload) return detail.error!
  return jsonResponse({ ok: true, ...detail.payload })
}

async function listRepairs(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, filters: JsonRecord) {
  const page = clampPage(filters.page, 1)
  const pageSize = clampPageSize(filters.page_size, 20, 100)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const scopedStoreSlug = isSuperAdmin(context) ? normalizeNullableString(filters.store_slug) : context.store_slug
  const search = String(filters.search ?? '').trim()

  let query = supabaseAdmin
    .from('repair_bookings')
    .select('id, booking_code, store_slug, repair_category, brand, device_model, issue_description, preferred_date, preferred_time, customer_name, phone, email, status, admin_notes, created_at, updated_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(from, to)

  if (scopedStoreSlug) query = query.eq('store_slug', scopedStoreSlug)
  const status = normalizeNullableString(filters.status)
  if (status) query = query.eq('status', status)
  if (search) {
    const safe = search.replace(/[%*,]/g, ' ').trim()
    query = query.or(`booking_code.ilike.%${safe}%,customer_name.ilike.%${safe}%,email.ilike.%${safe}%,phone.ilike.%${safe}%,device_model.ilike.%${safe}%`)
  }

  const { data, error, count } = await query
  if (error) throw error

  return {
    rows: data ?? [],
    page,
    page_size: pageSize,
    total: count ?? 0,
  }
}

async function updateRepair(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!REPAIR_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'You do not have permission to edit repair bookings.' }, 403)
  }

  const bookingId = Number(body.id)
  if (!Number.isFinite(bookingId)) {
    return jsonResponse({ ok: false, error: 'Repair booking id is missing.' }, 422)
  }

  const { data: existingBooking, error: existingError } = await supabaseAdmin
    .from('repair_bookings')
    .select('id, store_slug')
    .eq('id', bookingId)
    .maybeSingle()

  if (existingError || !existingBooking) {
    return jsonResponse({ ok: false, error: 'Repair booking was not found.' }, 404)
  }

  if (!isSuperAdmin(context) && context.store_slug && existingBooking.store_slug !== context.store_slug) {
    return jsonResponse({ ok: false, error: 'You can only update repair bookings from your own store.' }, 403)
  }

  const patch = {
    status: normalizeNullableString(body.status) ?? undefined,
    admin_notes: body.admin_notes === '' ? null : normalizeNullableString(body.admin_notes),
    preferred_date: body.preferred_date === '' ? null : normalizeNullableString(body.preferred_date),
    preferred_time: body.preferred_time === '' ? null : normalizeNullableString(body.preferred_time),
  }

  const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
  const { data, error } = await supabaseAdmin
    .from('repair_bookings')
    .update(cleanPatch)
    .eq('id', bookingId)
    .select('id, booking_code, status, admin_notes, preferred_date, preferred_time, updated_at')
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: 'Repair booking could not be updated.' }, 500)
  }

  return jsonResponse({ ok: true, row: data })
}

async function listCustomers(supabaseAdmin: ReturnType<typeof createClient>, _context: AdminContext, filters: JsonRecord) {
  const page = clampPage(filters.page, 1)
  const pageSize = clampPageSize(filters.page_size, 25, 100)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const search = String(filters.search ?? '').trim()

  let query = supabaseAdmin
    .from('customer_contacts')
    .select('id, contact_key, auth_user_id, first_name, last_name, full_name, email, email_normalized, phone_primary, phone_secondary, phone_other, company, business_name, abn_crn, labels, address_line_1, address_line_2, suburb, state, postcode, country, email_subscriber_status, sms_subscriber_status, source, imported_at, updated_at', { count: 'exact' })
    .order('updated_at', { ascending: false })
    .range(from, to)

  if (search) {
    const safe = search.replace(/[%*,]/g, ' ').trim()
    query = query.or(`first_name.ilike.%${safe}%,last_name.ilike.%${safe}%,full_name.ilike.%${safe}%,email.ilike.%${safe}%,phone_primary.ilike.%${safe}%,phone_secondary.ilike.%${safe}%,phone_other.ilike.%${safe}%,company.ilike.%${safe}%,business_name.ilike.%${safe}%`)
  }

  const emailStatus = normalizeNullableString(filters.email_status)
  if (emailStatus) query = query.eq('email_subscriber_status', normalizeMarketingStatus(emailStatus))

  const smsStatus = normalizeNullableString(filters.sms_status)
  if (smsStatus) query = query.eq('sms_subscriber_status', normalizeMarketingStatus(smsStatus))

  const { data, error, count } = await query
  if (error) throw error

  return {
    rows: data ?? [],
    page,
    page_size: pageSize,
    total: count ?? 0,
    can_edit: CUSTOMER_EDIT_ROLES.has(_context.role),
  }
}

function buildCustomerPatch(input: JsonRecord, existingEmail?: string | null, existingPhone?: string | null) {
  const firstName = normalizeNullableString(input.first_name)
  const lastName = normalizeNullableString(input.last_name)
  const fullName = [firstName, lastName].filter(Boolean).join(' ') || normalizeNullableString(input.full_name)
  const normalizedEmail = normalizeEmail(input.email)
  const emailInput = normalizeNullableString(input.email)
  const primaryPhone = normalizePhone(input.phone_primary)

  return {
    first_name: firstName,
    last_name: lastName,
    full_name: fullName,
    email: normalizedEmail ?? emailInput,
    email_normalized: normalizedEmail,
    phone_primary: primaryPhone,
    phone_secondary: normalizePhone(input.phone_secondary),
    phone_other: normalizePhone(input.phone_other),
    company: normalizeNullableString(input.company),
    business_name: normalizeNullableString(input.business_name),
    abn_crn: normalizeNullableString(input.abn_crn),
    labels: normalizeNullableString(input.labels),
    address_line_1: normalizeNullableString(input.address_line_1),
    address_line_2: normalizeNullableString(input.address_line_2),
    suburb: normalizeNullableString(input.suburb),
    state: normalizeNullableString(input.state),
    postcode: normalizeNullableString(input.postcode),
    country: normalizeNullableString(input.country) ?? 'AU',
    email_subscriber_status: normalizeMarketingStatus(input.email_subscriber_status),
    sms_subscriber_status: normalizeMarketingStatus(input.sms_subscriber_status),
    source: normalizeNullableString(input.source) ?? 'Admin',
    contact_key: getCustomerContactKey(normalizedEmail ?? existingEmail ?? null, primaryPhone ?? existingPhone ?? null),
  }
}

async function createCustomer(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CUSTOMER_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can create customers.' }, 403)
  }

  const customer = (body.customer ?? {}) as JsonRecord
  const patch = buildCustomerPatch(customer)
  if (!patch.first_name && !patch.last_name && !patch.email_normalized && !patch.phone_primary) {
    return jsonResponse({ ok: false, error: 'Enter at least a name, email or phone number.' }, 422)
  }

  const { data, error } = await supabaseAdmin
    .from('customer_contacts')
    .insert({
      ...patch,
      raw_data: { source: 'admin-panel' },
    })
    .select('id, first_name, last_name, full_name, email, phone_primary, updated_at')
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: error.code === '23505' ? 'A customer with this email or phone already exists.' : 'Customer could not be created.' }, 500)
  }

  return jsonResponse({ ok: true, row: data })
}

async function updateCustomer(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CUSTOMER_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can update customers.' }, 403)
  }

  const customerId = Number(body.id)
  if (!Number.isFinite(customerId)) {
    return jsonResponse({ ok: false, error: 'Customer id is missing.' }, 422)
  }

  const { data: existingRow, error: existingError } = await supabaseAdmin
    .from('customer_contacts')
    .select('id, email_normalized, phone_primary')
    .eq('id', customerId)
    .maybeSingle()

  if (existingError || !existingRow) {
    return jsonResponse({ ok: false, error: 'Customer was not found.' }, 404)
  }

  const customer = (body.customer ?? {}) as JsonRecord
  const patch = buildCustomerPatch(customer, existingRow.email_normalized, existingRow.phone_primary)
  if (!patch.first_name && !patch.last_name && !patch.email_normalized && !patch.phone_primary) {
    return jsonResponse({ ok: false, error: 'Enter at least a name, email or phone number.' }, 422)
  }

  const { data, error } = await supabaseAdmin
    .from('customer_contacts')
    .update(patch)
    .eq('id', customerId)
    .select('id, first_name, last_name, full_name, email, phone_primary, updated_at')
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: 'Customer could not be updated.' }, 500)
  }

  return jsonResponse({ ok: true, row: data })
}

async function deleteCustomer(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CUSTOMER_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can delete customers.' }, 403)
  }

  const customerId = Number(body.id)
  if (!Number.isFinite(customerId)) {
    return jsonResponse({ ok: false, error: 'Customer id is missing.' }, 422)
  }

  const { error } = await supabaseAdmin
    .from('customer_contacts')
    .delete()
    .eq('id', customerId)

  if (error) {
    return jsonResponse({ ok: false, error: 'Customer could not be deleted.' }, 500)
  }

  return jsonResponse({ ok: true })
}

async function listProducts(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, filters: JsonRecord) {
  const page = clampPage(filters.page, 1)
  const pageSize = clampPageSize(filters.page_size, 20, 100)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const search = String(filters.search ?? '').trim()

  let query = supabaseAdmin
    .from('products')
    .select('id, sku, slug, name, brand, category_id, pos_category_id, retail_price, stock_quantity, is_visible, is_pos_visible, image_url, updated_at', { count: 'exact' })
    .order('updated_at', { ascending: false })
    .range(from, to)

  const posCategoryId = normalizeNumber(filters.pos_category_id)
  if (posCategoryId !== null) query = query.eq('pos_category_id', posCategoryId)

  const visibility = normalizeNullableString(filters.visibility)
  if (visibility === 'visible') query = query.eq('is_visible', true)
  if (visibility === 'hidden') query = query.eq('is_visible', false)

  const posVisibility = normalizeNullableString(filters.pos_visibility)
  if (posVisibility === 'visible') query = query.eq('is_pos_visible', true)
  if (posVisibility === 'hidden') query = query.eq('is_pos_visible', false)

  const featured = normalizeNullableString(filters.featured)
  if (featured === 'featured') query = query.eq('is_featured', true)

  if (search) {
    const safe = search.replace(/[%*,]/g, ' ').trim()
    query = query.or(`name.ilike.%${safe}%,sku.ilike.%${safe}%,slug.ilike.%${safe}%,brand.ilike.%${safe}%,model.ilike.%${safe}%`)
  }

  const { data, error, count } = await query
  if (error) throw error

  return {
    rows: (data ?? []).map((row) => ({ ...row, detail_loaded: false })),
    page,
    page_size: pageSize,
    total: count ?? 0,
    can_edit: CATALOG_EDIT_ROLES.has(context.role),
  }
}

async function getProductDetail(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  const productId = Number(body.id)
  if (!Number.isFinite(productId)) {
    return jsonResponse({ ok: false, error: 'Product id is missing.' }, 422)
  }

  const { data, error } = await supabaseAdmin
    .from('products')
    .select('id, sku, slug, name, brand, model, category_id, pos_category_id, short_description, detail_html, retail_price, compare_at_price, cost_price, stock_quantity, is_visible, is_pos_visible, is_featured, image_url, compatibility, updated_at, created_at')
    .eq('id', productId)
    .maybeSingle()

  if (error || !data) {
    return jsonResponse({ ok: false, error: 'Product was not found.' }, 404)
  }

  const { data: imageRows, error: imageError } = await supabaseAdmin
    .from('product_images')
    .select('id, product_id, image_url, alt_text, sort_order, created_at')
    .eq('product_id', productId)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })

  if (imageError) {
    return jsonResponse({ ok: false, error: 'Product images could not be loaded.' }, 500)
  }

  return jsonResponse({
    ok: true,
    row: {
      ...data,
      images: imageRows ?? [],
      detail_loaded: true,
    },
    can_edit: CATALOG_EDIT_ROLES.has(context.role),
  })
}

async function createCategory(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can create categories.' }, 403)
  }

  const name = normalizeNullableString(body.name)
  if (!name) {
    return jsonResponse({ ok: false, error: 'Category name is required.' }, 422)
  }

  const desiredSlug = name
  const { data: existing, error: existingError } = await supabaseAdmin
    .from('categories')
    .select('id, name, slug')
    .ilike('name', name)
    .limit(1)
    .maybeSingle()

  if (existingError) {
    return jsonResponse({ ok: false, error: 'Existing categories could not be checked.' }, 500)
  }

  if (existing) {
    return jsonResponse({ ok: false, error: 'A category with this name already exists.' }, 409)
  }

  const slug = await ensureUniqueCategorySlug(supabaseAdmin, desiredSlug)
  const { data: category, error: insertError } = await supabaseAdmin
    .from('categories')
    .insert({ name, slug })
    .select('id, slug, name')
    .single()

  if (insertError || !category) {
    return jsonResponse({ ok: false, error: 'Category could not be created.' }, 500)
  }

  const { data: categories, error: categoriesError } = await supabaseAdmin
    .from('categories')
    .select('id, slug, name')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true })

  return jsonResponse({
    ok: true,
    category,
    categories: categoriesError ? [category] : (categories ?? [category]),
  })
}

async function updateCategory(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can update categories.' }, 403)
  }

  const id = normalizeNumber(body.id)
  if (id === null) {
    return jsonResponse({ ok: false, error: 'Category ID is required.' }, 422)
  }

  const name = normalizeNullableString(body.name)
  if (!name) {
    return jsonResponse({ ok: false, error: 'Category name is required.' }, 422)
  }

  const { data: existingName, error: existingNameError } = await supabaseAdmin
    .from('categories')
    .select('id, name, slug')
    .ilike('name', name)
    .neq('id', id)
    .limit(1)
    .maybeSingle()

  if (existingNameError) {
    return jsonResponse({ ok: false, error: 'Existing categories could not be checked.' }, 500)
  }

  if (existingName) {
    return jsonResponse({ ok: false, error: 'A category with this name already exists.' }, 409)
  }

  const desiredSlug = name
  const slug = await ensureUniqueCategorySlug(supabaseAdmin, desiredSlug, id)
  const { data: category, error: updateError } = await supabaseAdmin
    .from('categories')
    .update({ name, slug })
    .eq('id', id)
    .select('id, slug, name')
    .single()

  if (updateError || !category) {
    return jsonResponse({ ok: false, error: 'Category could not be updated.' }, 500)
  }

  const { data: categories, error: categoriesError } = await supabaseAdmin
    .from('categories')
    .select('id, slug, name')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true })

  return jsonResponse({
    ok: true,
    category,
    categories: categoriesError ? [category] : (categories ?? [category]),
  })
}

async function deleteCategory(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can delete categories.' }, 403)
  }

  const id = normalizeNumber(body.id)
  if (id === null) {
    return jsonResponse({ ok: false, error: 'Category ID is required.' }, 422)
  }

  const { data: category, error: categoryError } = await supabaseAdmin
    .from('categories')
    .select('id, slug, name')
    .eq('id', id)
    .maybeSingle()

  if (categoryError) {
    return jsonResponse({ ok: false, error: 'Category could not be loaded.' }, 500)
  }

  if (!category) {
    return jsonResponse({ ok: false, error: 'Category was not found.' }, 404)
  }

  const { count: productCount, error: countError } = await supabaseAdmin
    .from('products')
    .select('id', { count: 'exact', head: true })
    .eq('category_id', id)

  if (countError) {
    return jsonResponse({ ok: false, error: 'Category products could not be checked.' }, 500)
  }

  const { error: detachError } = await supabaseAdmin
    .from('products')
    .update({ category_id: null })
    .eq('category_id', id)

  if (detachError) {
    return jsonResponse({ ok: false, error: 'Products could not be removed from this category.' }, 500)
  }

  const { error: deleteError } = await supabaseAdmin
    .from('categories')
    .delete()
    .eq('id', id)

  if (deleteError) {
    return jsonResponse({ ok: false, error: 'Category could not be deleted.' }, 500)
  }

  const { data: categories, error: categoriesError } = await supabaseAdmin
    .from('categories')
    .select('id, slug, name')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true })

  return jsonResponse({
    ok: true,
    category,
    detached_product_count: productCount ?? 0,
    categories: categoriesError ? [] : (categories ?? []),
  })
}

async function createProduct(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can create products.' }, 403)
  }

  const productInput = (body.product ?? body) as JsonRecord
  const name = normalizeNullableString(productInput.name)
  if (!name) {
    return jsonResponse({ ok: false, error: 'Product name is required.' }, 422)
  }
  const posCategoryId = normalizeNumber(productInput.pos_category_id)
  if (posCategoryId === null) {
    return jsonResponse({ ok: false, error: 'Choose a POS product category.' }, 422)
  }

  const brand = normalizeNullableString(productInput.brand)
  const model = normalizeNullableString(productInput.model)
  const shortDescription =
    productInput.short_description === ''
      ? null
      : normalizeNullableString(productInput.short_description) ??
        `${name} available for online order and warehouse dispatch.`
  const slug = await ensureUniqueProductSlug(
    supabaseAdmin,
    normalizeNullableString(productInput.slug) ?? name,
  )
  const sku = await ensureUniqueProductSku(
    supabaseAdmin,
    normalizeNullableString(productInput.sku) ??
      `TM8-${slugifyProductValue(model ?? name, 'product').toUpperCase()}`,
  )
  const supplierId = await resolveSupplierIdByBrand(supabaseAdmin, brand)
  const detailHtml = normalizeProductDetailHtmlInput(productInput.detail_html)
  if (detailHtml.error) {
    return jsonResponse({ ok: false, error: detailHtml.error }, 422)
  }

  const insertPayload = {
    sku,
    slug,
    name,
    brand,
    model,
    upc: normalizeNullableString(productInput.upc),
    category_id: normalizeNumber(productInput.category_id),
    pos_category_id: posCategoryId,
    supplier_id: supplierId,
    short_description: shortDescription,
    description: normalizeNullableString(productInput.description) ?? shortDescription,
    condition_label: normalizeNullableString(productInput.condition_label) ?? 'New',
    compatibility: productInput.compatibility === '' ? null : normalizeNullableString(productInput.compatibility),
    cost_price: normalizeNumber(productInput.cost_price) ?? 0,
    retail_price: normalizeNumber(productInput.retail_price) ?? 0,
    compare_at_price: normalizeNumber(productInput.compare_at_price),
    image_url: normalizeNullableString(productInput.image_url),
    supplier_image_url: normalizeNullableString(productInput.supplier_image_url),
    supplier_product_url: normalizeNullableString(productInput.supplier_product_url),
    stock_quantity: normalizeNumber(productInput.stock_quantity) ?? 0,
    min_order_quantity: normalizeNumber(productInput.min_order_quantity) ?? 1,
    is_featured: typeof productInput.is_featured === 'boolean' ? productInput.is_featured : false,
    is_visible: typeof productInput.is_visible === 'boolean' ? productInput.is_visible : false,
    is_pos_visible: typeof productInput.is_pos_visible === 'boolean' ? productInput.is_pos_visible : true,
    seo_title: normalizeNullableString(productInput.seo_title) ?? buildProductSeoTitle(name),
    seo_description:
      normalizeNullableString(productInput.seo_description) ?? buildProductSeoDescription(shortDescription, name),
    detail_html: detailHtml.value,
  }

  const { data, error } = await supabaseAdmin
    .from('products')
    .insert(insertPayload)
    .select(
      'id, sku, slug, name, brand, model, category_id, pos_category_id, short_description, detail_html, retail_price, compare_at_price, cost_price, stock_quantity, is_visible, is_pos_visible, is_featured, image_url, compatibility, updated_at, created_at',
    )
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: 'Product could not be created.' }, 500)
  }

  await upsertWarehouseInventory(
    supabaseAdmin,
    data.id,
    Number(insertPayload.stock_quantity ?? 0),
    normalizeNullableString(productInput.shelf_location) ?? 'ONLINE',
  )

  return jsonResponse({ ok: true, row: { ...data, images: [] } })
}

async function cloneProduct(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can clone products.' }, 403)
  }

  const productId = Number(body.id)
  if (!Number.isFinite(productId)) {
    return jsonResponse({ ok: false, error: 'Product id is missing.' }, 422)
  }

  const { data: source, error: sourceError } = await supabaseAdmin
    .from('products')
    .select('*')
    .eq('id', productId)
    .maybeSingle()

  if (sourceError || !source) {
    return jsonResponse({ ok: false, error: 'Source product was not found.' }, 404)
  }

  const { data: sourceImages, error: imagesError } = await supabaseAdmin
    .from('product_images')
    .select('image_url, alt_text, sort_order')
    .eq('product_id', productId)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })

  if (imagesError) {
    return jsonResponse({ ok: false, error: 'Source product images could not be loaded.' }, 500)
  }

  const cloneName = `${String(source.name ?? 'Product').trim()} (Copy)`
  const cloneSlug = await ensureUniqueProductSlug(supabaseAdmin, `${String(source.slug ?? source.name ?? 'product')}-copy`)
  const cloneSku = await ensureUniqueProductSku(supabaseAdmin, `${String(source.sku ?? 'TM8-PRODUCT')}-COPY`)
  const detailHtml = normalizeProductDetailHtmlInput(source.detail_html)
  if (detailHtml.error) {
    return jsonResponse({ ok: false, error: detailHtml.error }, 422)
  }

  const clonePayload = {
    sku: cloneSku,
    slug: cloneSlug,
    name: cloneName,
    brand: source.brand ?? null,
    model: source.model ?? null,
    upc: source.upc ?? null,
    category_id: source.category_id ?? null,
    pos_category_id: source.pos_category_id ?? null,
    supplier_id: source.supplier_id ?? null,
    short_description: source.short_description ?? null,
    description: source.description ?? null,
    condition_label: source.condition_label ?? 'New',
    compatibility: source.compatibility ?? null,
    cost_price: source.cost_price ?? 0,
    retail_price: source.retail_price ?? 0,
    compare_at_price: source.compare_at_price ?? null,
    image_url: source.image_url ?? null,
    supplier_image_url: source.supplier_image_url ?? null,
    supplier_product_url: source.supplier_product_url ?? null,
    stock_quantity: source.stock_quantity ?? 0,
    min_order_quantity: source.min_order_quantity ?? 1,
    is_featured: false,
    is_visible: false,
    is_pos_visible: false,
    seo_title: buildProductSeoTitle(cloneName),
    seo_description: buildProductSeoDescription(source.short_description ?? null, cloneName),
    detail_html: detailHtml.value,
  }

  const { data: cloneRow, error: cloneError } = await supabaseAdmin
    .from('products')
    .insert(clonePayload)
    .select(
      'id, sku, slug, name, brand, model, category_id, pos_category_id, short_description, detail_html, retail_price, compare_at_price, cost_price, stock_quantity, is_visible, is_pos_visible, is_featured, image_url, compatibility, updated_at, created_at',
    )
    .single()

  if (cloneError || !cloneRow) {
    return jsonResponse({ ok: false, error: 'Product clone could not be created.' }, 500)
  }

  const clonedImages = (sourceImages ?? [])
    .map((image) => ({
      product_id: cloneRow.id,
      image_url: normalizeNullableString((image as { image_url?: string }).image_url),
      alt_text: normalizeNullableString((image as { alt_text?: string }).alt_text),
      sort_order: Number((image as { sort_order?: number }).sort_order) || 0,
    }))
    .filter((image) => image.image_url)

  if (clonedImages.length) {
    const { error: insertImagesError } = await supabaseAdmin
      .from('product_images')
      .insert(clonedImages)

    if (insertImagesError) {
      return jsonResponse({ ok: false, error: 'Cloned product images could not be saved.' }, 500)
    }
  }

  await upsertWarehouseInventory(
    supabaseAdmin,
    cloneRow.id,
    Number(clonePayload.stock_quantity ?? 0),
    'ONLINE',
  )

  return jsonResponse({ ok: true, row: { ...cloneRow, images: clonedImages } })
}

async function deleteProduct(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can delete products.' }, 403)
  }

  const productIds = Array.from(new Set(
    (Array.isArray(body.ids) ? body.ids : [body.id])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0),
  )).slice(0, 100)

  if (!productIds.length) {
    return jsonResponse({ ok: false, error: 'At least one product is required.' }, 422)
  }

  const { data: products, error: productError } = await supabaseAdmin
    .from('products')
    .select('id, name, image_url')
    .in('id', productIds)

  if (productError) {
    return jsonResponse({ ok: false, error: 'Products could not be checked before deletion.' }, 500)
  }
  if ((products ?? []).length !== productIds.length) {
    return jsonResponse({ ok: false, error: 'One or more products were not found. Refresh the list and try again.' }, 409)
  }

  const { data: imageRows, error: imageError } = await supabaseAdmin
    .from('product_images')
    .select('image_url')
    .in('product_id', productIds)

  if (imageError) {
    return jsonResponse({ ok: false, error: 'Product images could not be checked before deletion.' }, 500)
  }

  const candidateImageUrls = Array.from(new Set([
    ...(products ?? []).map((product) => normalizeNullableString((product as { image_url?: string }).image_url)),
    ...(imageRows ?? []).map((image) => normalizeNullableString((image as { image_url?: string }).image_url)),
  ].filter((value): value is string => Boolean(value))))

  const { data: deletedProducts, error: deleteError } = await supabaseAdmin
    .from('products')
    .delete()
    .in('id', productIds)
    .select('id, name')

  if (deleteError) {
    return jsonResponse({ ok: false, error: `Products could not be deleted: ${deleteError.message}` }, 500)
  }
  if ((deletedProducts ?? []).length !== productIds.length) {
    return jsonResponse({ ok: false, error: 'One or more products could not be deleted.' }, 409)
  }

  let storageCleanupWarning: string | null = null
  if (candidateImageUrls.length) {
    const stillReferenced = new Set<string>()
    let canCleanStorage = true
    for (let index = 0; index < candidateImageUrls.length; index += 100) {
      const urlBatch = candidateImageUrls.slice(index, index + 100)
      const [productReferenceResult, galleryReferenceResult, orderReferenceResult] = await Promise.all([
        supabaseAdmin.from('products').select('image_url').in('image_url', urlBatch),
        supabaseAdmin.from('product_images').select('image_url').in('image_url', urlBatch),
        supabaseAdmin.from('order_items').select('image_url').in('image_url', urlBatch),
      ])
      if (productReferenceResult.error || galleryReferenceResult.error || orderReferenceResult.error) {
        canCleanStorage = false
        storageCleanupWarning = 'Products were deleted, but unused image files were retained because shared-image checks could not be completed.'
        break
      }
      const productReferences = productReferenceResult.data
      const galleryReferences = galleryReferenceResult.data
      const orderReferences = orderReferenceResult.data
      ;[...(productReferences ?? []), ...(galleryReferences ?? []), ...(orderReferences ?? [])]
        .map((row) => normalizeNullableString((row as { image_url?: string }).image_url))
        .filter((value): value is string => Boolean(value))
        .forEach((value) => stillReferenced.add(value))
    }

    const unusedStoragePaths = canCleanStorage
      ? Array.from(new Set(
          candidateImageUrls
            .filter((imageUrl) => !stillReferenced.has(imageUrl))
            .map(getProductImageStoragePath)
            .filter((value): value is string => Boolean(value)),
        ))
      : []

    for (let index = 0; index < unusedStoragePaths.length; index += 1000) {
      const { error: storageError } = await supabaseAdmin
        .storage
        .from(PRODUCT_IMAGE_BUCKET)
        .remove(unusedStoragePaths.slice(index, index + 1000))
      if (storageError) {
        storageCleanupWarning = 'Products were deleted, but one or more unused image files could not be removed.'
        break
      }
    }
  }

  return jsonResponse({
    ok: true,
    ids: productIds,
    rows: deletedProducts ?? [],
    deleted_count: deletedProducts?.length ?? 0,
    storage_warning: storageCleanupWarning,
  })
}

async function importProductsFromRows(
  supabaseAdmin: ReturnType<typeof createClient>,
  context: AdminContext,
  body: JsonRecord,
) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can import products.' }, 403)
  }

  const rows = Array.isArray(body.rows) ? body.rows as JsonRecord[] : []
  if (!rows.length) {
    return jsonResponse({ ok: false, error: 'No product rows were provided.' }, 422)
  }

  const fallbackPosCategoryId = normalizeNumber(body.pos_category_id)
  const results: Array<{ sku: string; name: string; action: 'created' | 'updated' }> = []
  let createdCount = 0
  let updatedCount = 0

  for (const row of rows) {
    const name = normalizeNullableString(row.name)
    if (!name) continue

    const hasImportField = (key: string) => Object.prototype.hasOwnProperty.call(row, key)
    const setStringPatch = (patch: JsonRecord, key: string, value: unknown) => {
      const normalized = normalizeNullableString(value)
      if (normalized !== null) patch[key] = normalized
    }
    const setNumberPatch = (patch: JsonRecord, key: string, value: unknown) => {
      const normalized = normalizeNumber(value)
      if (normalized !== null) patch[key] = normalized
    }

    const brand = normalizeNullableString(row.brand)
    const model = normalizeNullableString(row.model)
    const desiredSku =
      normalizeNullableString(row.sku) ??
      `TM8-${slugifyProductValue(model ?? name, 'product').toUpperCase()}`
    const hasShortDescription = hasImportField('short_description')
    const hasDescription = hasImportField('description')
    const importedShortDescription =
      hasShortDescription && row.short_description === ''
        ? null
        : hasShortDescription
          ? normalizeNullableString(row.short_description)
          : null
    const shortDescription = importedShortDescription ?? `${name} available for online order and warehouse dispatch.`
    const importedDescription =
      hasDescription && row.description === ''
        ? null
        : hasDescription
          ? normalizeNullableString(row.description)
          : null
    const stockQuantity = normalizeNumber(row.stock_quantity)
    const supplierId = await resolveSupplierIdByBrand(supabaseAdmin, brand)

    const { data: existing, error: existingError } = await supabaseAdmin
      .from('products')
      .select('id, sku, slug')
      .eq('sku', desiredSku)
      .maybeSingle()

    if (existingError) {
      return jsonResponse({ ok: false, error: 'Existing products could not be checked during import.' }, 500)
    }

    if (existing) {
      const patch: JsonRecord = { name }
      if (brand && brand !== 'UNASSIGNED') patch.brand = brand
      setStringPatch(patch, 'model', row.model)
      setStringPatch(patch, 'upc', row.upc)
      const posCategoryId = normalizeNumber(row.pos_category_id) ?? fallbackPosCategoryId
      if (posCategoryId !== null) patch.pos_category_id = posCategoryId
      if (supplierId !== null) patch.supplier_id = supplierId
      if (importedShortDescription !== null) patch.short_description = importedShortDescription
      if (importedDescription !== null) patch.description = importedDescription
      setStringPatch(patch, 'condition_label', row.condition_label)
      if (hasImportField('compatibility')) {
        patch.compatibility = row.compatibility === '' ? null : normalizeNullableString(row.compatibility)
      }
      setNumberPatch(patch, 'cost_price', row.cost_price)
      setNumberPatch(patch, 'retail_price', row.retail_price)
      if (hasImportField('compare_at_price')) {
        patch.compare_at_price = normalizeNumber(row.compare_at_price)
      }
      setStringPatch(patch, 'image_url', row.image_url)
      setStringPatch(patch, 'supplier_image_url', row.supplier_image_url)
      setStringPatch(patch, 'supplier_product_url', row.supplier_product_url)
      if (stockQuantity !== null) patch.stock_quantity = stockQuantity
      setNumberPatch(patch, 'min_order_quantity', row.min_order_quantity)
      if (typeof row.is_featured === 'boolean') patch.is_featured = row.is_featured
      if (typeof row.is_visible === 'boolean') patch.is_visible = row.is_visible
      if (typeof row.is_pos_visible === 'boolean') patch.is_pos_visible = row.is_pos_visible
      setStringPatch(patch, 'seo_title', row.seo_title)
      setStringPatch(patch, 'seo_description', row.seo_description)
      if (hasImportField('detail_html')) {
        const detailHtml = normalizeProductDetailHtmlInput(row.detail_html)
        if (detailHtml.error) {
          return jsonResponse({ ok: false, error: `${desiredSku}: ${detailHtml.error}` }, 422)
        }
        patch.detail_html = detailHtml.value
      }

      const { error: updateError } = await supabaseAdmin
        .from('products')
        .update(patch)
        .eq('id', existing.id)

      if (updateError) {
        return jsonResponse({ ok: false, error: `Product import failed while updating ${desiredSku}.` }, 500)
      }

      if (stockQuantity !== null) {
        await upsertWarehouseInventory(
          supabaseAdmin,
          existing.id,
          stockQuantity,
          normalizeNullableString(row.shelf_location) ?? 'ONLINE',
        )
      }

      updatedCount += 1
      results.push({ sku: desiredSku, name, action: 'updated' })
      continue
    }

    const slug = await ensureUniqueProductSlug(
      supabaseAdmin,
      normalizeNullableString(row.slug) ?? name,
    )
    const uniqueSku = await ensureUniqueProductSku(supabaseAdmin, desiredSku)
    const detailHtml = normalizeProductDetailHtmlInput(row.detail_html)
    if (detailHtml.error) {
      return jsonResponse({ ok: false, error: `${uniqueSku}: ${detailHtml.error}` }, 422)
    }
    const posCategoryId = normalizeNumber(row.pos_category_id) ?? fallbackPosCategoryId
    if (posCategoryId === null) {
      return jsonResponse({ ok: false, error: `${uniqueSku}: choose a POS product category.` }, 422)
    }

    const insertPayload = {
      sku: uniqueSku,
      slug,
      name,
      brand,
      model,
      upc: normalizeNullableString(row.upc),
      category_id: normalizeNumber(row.category_id),
      pos_category_id: posCategoryId,
      supplier_id: supplierId,
      short_description: shortDescription,
      description: normalizeNullableString(row.description) ?? shortDescription,
      condition_label: normalizeNullableString(row.condition_label) ?? 'New',
      compatibility: row.compatibility === '' ? null : normalizeNullableString(row.compatibility),
      cost_price: normalizeNumber(row.cost_price) ?? 0,
      retail_price: normalizeNumber(row.retail_price) ?? 0,
      compare_at_price: normalizeNumber(row.compare_at_price),
      image_url: normalizeNullableString(row.image_url),
      supplier_image_url: normalizeNullableString(row.supplier_image_url),
      supplier_product_url: normalizeNullableString(row.supplier_product_url),
      stock_quantity: stockQuantity ?? 0,
      min_order_quantity: normalizeNumber(row.min_order_quantity) ?? 1,
      is_featured: typeof row.is_featured === 'boolean' ? row.is_featured : false,
      is_visible: typeof row.is_visible === 'boolean' ? row.is_visible : true,
      is_pos_visible: typeof row.is_pos_visible === 'boolean' ? row.is_pos_visible : true,
      seo_title: normalizeNullableString(row.seo_title) ?? buildProductSeoTitle(name),
      seo_description:
        normalizeNullableString(row.seo_description) ?? buildProductSeoDescription(shortDescription, name),
      detail_html: detailHtml.value,
    }

    const { data: createdRow, error: createError } = await supabaseAdmin
      .from('products')
      .insert(insertPayload)
      .select('id')
      .single()

    if (createError || !createdRow) {
      return jsonResponse({ ok: false, error: `Product import failed while creating ${uniqueSku}.` }, 500)
    }

    await upsertWarehouseInventory(
      supabaseAdmin,
      createdRow.id,
      stockQuantity ?? 0,
      normalizeNullableString(row.shelf_location) ?? 'ONLINE',
    )

    createdCount += 1
    results.push({ sku: uniqueSku, name, action: 'created' })
  }

  return jsonResponse({
    ok: true,
    created_count: createdCount,
    updated_count: updatedCount,
    total: results.length,
    rows: results,
  })
}

async function updateProduct(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can update products.' }, 403)
  }

  const productId = Number(body.id)
  if (!Number.isFinite(productId)) {
    return jsonResponse({ ok: false, error: 'Product id is missing.' }, 422)
  }

  const name = normalizeNullableString(body.name)
  if (!name) {
    return jsonResponse({ ok: false, error: 'Product name is required.' }, 422)
  }
  const model = normalizeNullableString(body.model)
  const { data: existingProduct, error: existingProductError } = await supabaseAdmin
    .from('products')
    .select('id, sku, slug')
    .eq('id', productId)
    .maybeSingle()

  if (existingProductError) {
    return jsonResponse({ ok: false, error: 'Product could not be loaded before saving.' }, 500)
  }
  if (!existingProduct) {
    return jsonResponse({ ok: false, error: 'Product was not found.' }, 404)
  }

  const submittedSku = normalizeNullableString(body.sku)
  const existingSku = normalizeNullableString((existingProduct as { sku?: string }).sku)
  const desiredSku = looksLikeCloneSku(submittedSku ?? existingSku)
    ? defaultProductSku(name, model)
    : (submittedSku ?? existingSku ?? defaultProductSku(name, model))
  const sku = await ensureUniqueProductSku(supabaseAdmin, desiredSku, productId)
  const slug = await ensureUniqueProductSlug(
    supabaseAdmin,
    normalizeNullableString(body.slug) ?? name,
    productId,
  )

  const stockQuantity = normalizeNumber(body.stock_quantity)
  if (stockQuantity === null) {
    return jsonResponse({ ok: false, error: 'Total stock is required.' }, 422)
  }
  const posCategoryId = normalizeNumber(body.pos_category_id)
  if (posCategoryId === null) {
    return jsonResponse({ ok: false, error: 'Choose a POS product category.' }, 422)
  }

  const imagesInput = Array.isArray(body.images) ? body.images : null
  const normalizedImages = imagesInput
    ? imagesInput
        .map((image, index) => ({
          product_id: productId,
          image_url: normalizeNullableString((image as JsonRecord).image_url),
          alt_text: normalizeNullableString((image as JsonRecord).alt_text),
          sort_order: index,
        }))
        .filter((image) => image.image_url)
    : null

  const heroImageUrl = normalizedImages?.[0]?.image_url ?? normalizeNullableString(body.image_url)
  const detailHtml = normalizeProductDetailHtmlInput(body.detail_html)
  if (detailHtml.error) {
    return jsonResponse({ ok: false, error: detailHtml.error }, 422)
  }

  const patch: JsonRecord = {
    sku,
    slug,
    name,
    brand: normalizeNullableString(body.brand),
    model,
    pos_category_id: posCategoryId,
    short_description: body.short_description === '' ? null : normalizeNullableString(body.short_description),
    compatibility: body.compatibility === '' ? null : normalizeNullableString(body.compatibility),
    retail_price: normalizeNumber(body.retail_price),
    compare_at_price: normalizeNumber(body.compare_at_price),
    cost_price: normalizeNumber(body.cost_price),
    stock_quantity: stockQuantity,
    is_visible: typeof body.is_visible === 'boolean' ? body.is_visible : undefined,
    is_pos_visible: typeof body.is_pos_visible === 'boolean' ? body.is_pos_visible : undefined,
    is_featured: typeof body.is_featured === 'boolean' ? body.is_featured : undefined,
    image_url: heroImageUrl,
    detail_html: detailHtml.value,
  }
  if (Object.prototype.hasOwnProperty.call(body, 'category_id')) {
    patch.category_id = normalizeNumber(body.category_id)
  }

  const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
  const { data, error } = await supabaseAdmin
    .from('products')
    .update(cleanPatch)
    .eq('id', productId)
    .select('id, sku, slug, name, brand, model, category_id, pos_category_id, short_description, detail_html, retail_price, compare_at_price, cost_price, stock_quantity, is_visible, is_pos_visible, is_featured, image_url, compatibility, updated_at, created_at')
    .single()

  if (error) {
    if (error.code === '23503') {
      return jsonResponse({ ok: false, error: 'Selected POS category does not exist.' }, 422)
    }
    return jsonResponse({ ok: false, error: `Product could not be updated: ${error.message}` }, 500)
  }

  if (normalizedImages) {
    const { error: deleteImagesError } = await supabaseAdmin
      .from('product_images')
      .delete()
      .eq('product_id', productId)

    if (deleteImagesError) {
      return jsonResponse({ ok: false, error: 'Product images could not be updated.' }, 500)
    }

    if (normalizedImages.length) {
      const { error: insertImagesError } = await supabaseAdmin
        .from('product_images')
        .insert(normalizedImages)

      if (insertImagesError) {
        return jsonResponse({ ok: false, error: 'Product images could not be saved.' }, 500)
      }
    }
  }

  return jsonResponse({
    ok: true,
    row: {
      ...data,
      images: normalizedImages ?? undefined,
      detail_loaded: true,
    },
  })
}

async function updateProductVisibility(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can change product visibility.' }, 403)
  }

  const field = String(body.field ?? '').trim()
  if (field !== 'is_visible' && field !== 'is_pos_visible') {
    return jsonResponse({ ok: false, error: 'Visibility field is invalid.' }, 422)
  }
  if (typeof body.value !== 'boolean') {
    return jsonResponse({ ok: false, error: 'Visibility value must be true or false.' }, 422)
  }

  const ids = Array.from(new Set(
    (Array.isArray(body.ids) ? body.ids : [body.id])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0),
  )).slice(0, 100)

  if (!ids.length) {
    return jsonResponse({ ok: false, error: 'At least one product is required.' }, 422)
  }

  const { data, error } = await supabaseAdmin
    .from('products')
    .update({ [field]: body.value })
    .in('id', ids)
    .select('id, is_visible, is_pos_visible, updated_at')

  if (error) {
    return jsonResponse({ ok: false, error: `Product visibility could not be updated: ${error.message}` }, 500)
  }
  if ((data ?? []).length !== ids.length) {
    return jsonResponse({ ok: false, error: 'One or more products could not be updated.' }, 409)
  }

  return jsonResponse({ ok: true, rows: data ?? [] })
}

async function uploadProductDetailImage(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!CATALOG_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'Only super admins can upload product images.' }, 403)
  }

  const productId = Number(body.product_id)
  if (!Number.isFinite(productId)) {
    return jsonResponse({ ok: false, error: 'Product id is missing.' }, 422)
  }

  const bytes = decodeBase64ToBytes(body.data_base64)
  if (!bytes || bytes.byteLength === 0) {
    return jsonResponse({ ok: false, error: 'Image data is missing.' }, 422)
  }

  if (bytes.byteLength > 8 * 1024 * 1024) {
    return jsonResponse({ ok: false, error: 'Image is too large. Please use a file under 8MB.' }, 422)
  }

  const contentType = String(body.content_type ?? '').trim().toLowerCase()
  if (contentType !== 'image/webp' || !isWebpImage(bytes)) {
    return jsonResponse({ ok: false, error: 'Product images must be converted to WebP before upload.' }, 422)
  }

  const productSlug = normalizeStorageSegment(body.product_slug, `product-${productId}`)
  const randomSuffix = crypto.randomUUID().slice(0, 8)
  const storagePath = `product-details/${productSlug}/${Date.now()}-${randomSuffix}.webp`

  const { error: uploadError } = await supabaseAdmin
    .storage
    .from(PRODUCT_IMAGE_BUCKET)
    .upload(storagePath, bytes, {
      contentType,
      upsert: false,
    })

  if (uploadError) {
    return jsonResponse({ ok: false, error: 'Product detail image could not be uploaded.' }, 500)
  }

  const { data: publicData } = supabaseAdmin
    .storage
    .from(PRODUCT_IMAGE_BUCKET)
    .getPublicUrl(storagePath)

  return jsonResponse({
    ok: true,
    bucket: PRODUCT_IMAGE_BUCKET,
    storage_path: storagePath,
    public_url: publicData.publicUrl,
  })
}

async function listInventory(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, filters: JsonRecord) {
  const page = clampPage(filters.page, 1)
  const pageSize = clampPageSize(filters.page_size, 25, 100)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const sharedLists = await getSharedLists(supabaseAdmin)
  const requestedStoreSlug = normalizeNullableString(filters.store_slug)
  const effectiveStoreSlug = isSuperAdmin(context) ? requestedStoreSlug : context.store_slug

  let scopedStoreId: number | null = null
  if (effectiveStoreSlug) {
    const store = sharedLists.stores.find((item) => item.slug === effectiveStoreSlug)
    if (store) scopedStoreId = store.id
  }

  let productIds: number[] | null = null
  const search = String(filters.search ?? '').trim()
  if (search) {
    const safe = search.replace(/[%*,]/g, ' ').trim()
    const { data: matchedProducts } = await supabaseAdmin
      .from('products')
      .select('id')
      .or(`name.ilike.%${safe}%,sku.ilike.%${safe}%,brand.ilike.%${safe}%`)
      .limit(100)
    productIds = (matchedProducts ?? []).map((item) => (item as { id: number }).id)
    if (!productIds.length) {
      return { rows: [], page, page_size: pageSize, total: 0 }
    }
  }

  let query = supabaseAdmin
    .from('product_store_inventory')
    .select('id, product_id, store_id, quantity, shelf_location, updated_at', { count: 'exact' })
    .order('updated_at', { ascending: false })
    .range(from, to)

  if (scopedStoreId) query = query.eq('store_id', scopedStoreId)
  if (productIds?.length) query = query.in('product_id', productIds)
  if (filters.low_stock_only === true) query = query.lte('quantity', 5)

  const { data, error, count } = await query
  if (error) throw error

  const productIdList = Array.from(new Set((data ?? []).map((row) => (row as { product_id: number }).product_id)))
  const storeIdList = Array.from(new Set((data ?? []).map((row) => (row as { store_id: number }).store_id)))

  const [{ data: products }, { data: stores }] = await Promise.all([
    productIdList.length
      ? supabaseAdmin.from('products').select('id, sku, name, brand, image_url, stock_quantity, is_visible').in('id', productIdList)
      : Promise.resolve({ data: [] as unknown[] }),
    storeIdList.length
      ? supabaseAdmin.from('stores').select('id, slug, name').in('id', storeIdList)
      : Promise.resolve({ data: [] as unknown[] }),
  ])

  const productsById = new Map((products ?? []).map((item) => [(item as { id: number }).id, item]))
  const storesById = new Map((stores ?? []).map((item) => [(item as { id: number }).id, item]))

  return {
    rows: (data ?? []).map((row) => ({
      ...row,
      product: productsById.get((row as { product_id: number }).product_id) ?? null,
      store: storesById.get((row as { store_id: number }).store_id) ?? null,
    })),
    page,
    page_size: pageSize,
    total: count ?? 0,
    can_edit: INVENTORY_EDIT_ROLES.has(context.role),
  }
}

async function refreshProductStock(supabaseAdmin: ReturnType<typeof createClient>, productId: number) {
  const { data: rows } = await supabaseAdmin
    .from('product_store_inventory')
    .select('quantity')
    .eq('product_id', productId)

  const stockTotal = Number((rows ?? []).reduce((sum, row) => sum + (Number((row as { quantity?: number }).quantity) || 0), 0))
  await supabaseAdmin
    .from('products')
    .update({ stock_quantity: stockTotal })
    .eq('id', productId)
}

async function updateInventory(supabaseAdmin: ReturnType<typeof createClient>, context: AdminContext, body: JsonRecord) {
  if (!INVENTORY_EDIT_ROLES.has(context.role)) {
    return jsonResponse({ ok: false, error: 'You do not have permission to edit inventory.' }, 403)
  }

  const inventoryId = Number(body.id)
  if (!Number.isFinite(inventoryId)) {
    return jsonResponse({ ok: false, error: 'Inventory row id is missing.' }, 422)
  }

  const { data: existingRow, error: existingError } = await supabaseAdmin
    .from('product_store_inventory')
    .select('id, product_id, store_id')
    .eq('id', inventoryId)
    .maybeSingle()

  if (existingError || !existingRow) {
    return jsonResponse({ ok: false, error: 'Inventory row was not found.' }, 404)
  }

  if (!isSuperAdmin(context) && context.store_slug) {
    const { data: storeRow } = await supabaseAdmin
      .from('stores')
      .select('id, slug')
      .eq('id', existingRow.store_id)
      .maybeSingle()

    if (!storeRow || storeRow.slug !== context.store_slug) {
      return jsonResponse({ ok: false, error: 'You can only update inventory in your own store.' }, 403)
    }
  }

  const quantity = normalizeNumber(body.quantity)
  if (quantity === null) {
    return jsonResponse({ ok: false, error: 'Inventory quantity is invalid.' }, 422)
  }

  const { data, error } = await supabaseAdmin
    .from('product_store_inventory')
    .update({
      quantity,
      shelf_location: body.shelf_location === '' ? null : normalizeNullableString(body.shelf_location),
    })
    .eq('id', inventoryId)
    .select('id, product_id, store_id, quantity, shelf_location, updated_at')
    .single()

  if (error) {
    return jsonResponse({ ok: false, error: 'Inventory row could not be updated.' }, 500)
  }

  await refreshProductStock(supabaseAdmin, data.product_id)

  return jsonResponse({ ok: true, row: data })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method not allowed.' }, 405)
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ ok: false, error: 'Supabase admin service is not configured.' }, 500)
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey)
    const { error: authError, context } = await getAdminContext(supabaseAdmin, req)
    if (authError || !context) return authError

    const body = (await req.json()) as JsonRecord
    const action = String(body.action ?? '').trim()

    if (action === 'bootstrap') {
      const sharedLists = await getSharedLists(supabaseAdmin)
      return jsonResponse({
        ok: true,
        admin: context,
        capabilities: {
          can_edit_orders: ORDER_EDIT_ROLES.has(context.role),
          can_refund_orders: ORDER_REFUND_ROLES.has(context.role),
          can_edit_repairs: REPAIR_EDIT_ROLES.has(context.role),
          can_edit_products: CATALOG_EDIT_ROLES.has(context.role),
          can_edit_inventory: INVENTORY_EDIT_ROLES.has(context.role),
          can_edit_customers: CUSTOMER_EDIT_ROLES.has(context.role),
          can_view_all_stores: isSuperAdmin(context),
          can_manage_payments: isSuperAdmin(context),
        },
        stores: sharedLists.stores,
        categories: sharedLists.categories,
        pos_categories: sharedLists.pos_categories,
      })
    }

    if (action === 'dashboard') {
      const sharedLists = await getSharedLists(supabaseAdmin)
      const dashboard = await getDashboardData(supabaseAdmin, context)
      return jsonResponse({ ok: true, ...dashboard, stores: sharedLists.stores })
    }

    if (action === 'orders_list') {
      const sharedLists = await getSharedLists(supabaseAdmin)
      const result = await listOrders(supabaseAdmin, context, body.filters as JsonRecord ?? {})
      return jsonResponse({ ok: true, ...result, stores: sharedLists.stores })
    }

    if (action === 'order_get') {
      return await getOrderDetail(supabaseAdmin, context, body)
    }

    if (action === 'order_update') {
      return await updateOrder(supabaseAdmin, context, body)
    }

    if (action === 'order_action') {
      return await runOrderAction(supabaseAdmin, context, body)
    }

    if (action === 'payment_settings_get') {
      return await getPaymentSettings(supabaseAdmin, context)
    }

    if (action === 'payment_settings_update') {
      return await updatePaymentSettings(supabaseAdmin, context, body)
    }

    if (action === 'repairs_list') {
      const sharedLists = await getSharedLists(supabaseAdmin)
      const result = await listRepairs(supabaseAdmin, context, body.filters as JsonRecord ?? {})
      return jsonResponse({ ok: true, ...result, stores: sharedLists.stores })
    }

    if (action === 'repair_update') {
      return await updateRepair(supabaseAdmin, context, body)
    }

    if (action === 'customers_list') {
      const result = await listCustomers(supabaseAdmin, context, body.filters as JsonRecord ?? {})
      return jsonResponse({ ok: true, ...result })
    }

    if (action === 'customer_create') {
      return await createCustomer(supabaseAdmin, context, body)
    }

    if (action === 'customer_update') {
      return await updateCustomer(supabaseAdmin, context, body)
    }

    if (action === 'customer_delete') {
      return await deleteCustomer(supabaseAdmin, context, body)
    }

    if (action === 'products_list') {
      const result = await listProducts(supabaseAdmin, context, body.filters as JsonRecord ?? {})
      return jsonResponse({ ok: true, ...result })
    }

    if (action === 'product_detail') {
      return await getProductDetail(supabaseAdmin, context, body)
    }

    if (action === 'category_create') {
      return await createCategory(supabaseAdmin, context, body)
    }

    if (action === 'category_update') {
      return await updateCategory(supabaseAdmin, context, body)
    }

    if (action === 'category_delete') {
      return await deleteCategory(supabaseAdmin, context, body)
    }

    if (action === 'product_create') {
      return await createProduct(supabaseAdmin, context, body)
    }

    if (action === 'product_clone') {
      return await cloneProduct(supabaseAdmin, context, body)
    }

    if (action === 'product_delete') {
      return await deleteProduct(supabaseAdmin, context, body)
    }

    if (action === 'products_import_excel_rows') {
      return await importProductsFromRows(supabaseAdmin, context, body)
    }

    if (action === 'product_update') {
      return await updateProduct(supabaseAdmin, context, body)
    }

    if (action === 'product_visibility_update') {
      return await updateProductVisibility(supabaseAdmin, context, body)
    }

    if (action === 'product_detail_image_upload') {
      return await uploadProductDetailImage(supabaseAdmin, context, body)
    }

    if (action === 'inventory_list') {
      const sharedLists = await getSharedLists(supabaseAdmin)
      const result = await listInventory(supabaseAdmin, context, body.filters as JsonRecord ?? {})
      return jsonResponse({ ok: true, ...result, stores: sharedLists.stores })
    }

    if (action === 'inventory_update') {
      return await updateInventory(supabaseAdmin, context, body)
    }

    return jsonResponse({ ok: false, error: 'Unknown admin action.' }, 400)
  } catch (error) {
    return jsonResponse(
      {
        ok: false,
        error: error instanceof Error ? error.message : 'Admin panel request failed.',
      },
      500,
    )
  }
})
