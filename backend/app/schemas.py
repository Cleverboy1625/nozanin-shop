from datetime import date, datetime
from typing import List, Optional
from pydantic import BaseModel, ConfigDict, Field, model_validator


class VariantIn(BaseModel):
    label: str = Field(min_length=1, max_length=100)
    color: Optional[str] = None
    image_url: Optional[str] = None
    price: int = Field(gt=0)
    old_price: Optional[int] = Field(default=None, gt=0)
    stock_qty: int = Field(default=0, ge=0)


class VariantOut(VariantIn):
    id: str
    model_config = ConfigDict(from_attributes=True)


class ProductIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    category: str = Field(min_length=1, max_length=100, pattern="^[a-z0-9-]+$")
    emoji: Optional[str] = "👗"
    description: Optional[str] = ""
    image_url: Optional[str] = None
    seller_id: Optional[str] = None
    publish_to_channel: bool = True
    post_style: str = Field(default="sales", pattern="^(sales|premium|minimal)$")
    variants: List[VariantIn]


class ProductPostPreviewOut(BaseModel):
    product_id: str
    style: str
    caption: str
    targets: List[str] = []
    image_url: Optional[str] = None


class ProductPublishOut(BaseModel):
    ok: bool
    sent_count: int = 0
    targets: List[str] = []
    caption: str = ""
    errors: List[str] = []


class ProductOut(BaseModel):
    id: str
    name: str
    category: str
    emoji: str
    description: str
    image_url: Optional[str]
    seller_id: Optional[str] = None
    variants: List[VariantOut]
    rating: float = 0
    rating_count: int = 0
    model_config = ConfigDict(from_attributes=True)


class ProductImageIn(BaseModel):
    url: str
    position: Optional[int] = 0


class ProductImageOut(BaseModel):
    id: str
    url: str
    position: int
    model_config = ConfigDict(from_attributes=True)


class ProductSizeGuideIn(BaseModel):
    content: str


class ReviewIn(BaseModel):
    author_name: Optional[str] = None
    text: str = Field(min_length=1, max_length=2000)


class ReviewOut(BaseModel):
    id: str
    product_id: str
    author_name: Optional[str]
    text: str
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class RatingIn(BaseModel):
    stars: int = Field(ge=1, le=5)


class RatingOut(BaseModel):
    product_id: str
    rating: float
    rating_count: int
    user_stars: int


class FavoriteOut(BaseModel):
    product: ProductOut
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class ProductDetailOut(ProductOut):
    images: List[ProductImageOut] = []
    size_guide: Optional[str] = None
    reviews: List[ReviewOut] = []
    is_favorite: bool = False
    views_count: int = 0
    in_cart_count: int = 0


class OrderItemIn(BaseModel):
    variant_id: str = Field(min_length=1)
    qty: int = Field(gt=0)


class OrderIn(BaseModel):
    customer_name: str = Field(min_length=1, max_length=200)
    customer_phone: str = Field(min_length=3, max_length=50)
    customer_address: str = Field(min_length=1, max_length=1000)
    delivery_date: date
    note: Optional[str] = None
    promo_code: Optional[str] = None
    delivery_latitude: Optional[float] = Field(default=None, ge=-90, le=90)
    delivery_longitude: Optional[float] = Field(default=None, ge=-180, le=180)
    items: List[OrderItemIn]


class OrderItemOut(BaseModel):
    id: str
    product_name: str
    variant_label: str
    color: Optional[str]
    price: int
    qty: int
    model_config = ConfigDict(from_attributes=True)


class OrderStatusEventOut(BaseModel):
    id: str
    status: str
    note: Optional[str]
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class OrderOut(BaseModel):
    id: str
    telegram_user_id: int
    customer_name: str
    customer_phone: str
    customer_address: Optional[str] = None
    delivery_date: date
    note: Optional[str]
    total: int
    status: str
    created_at: datetime
    items: List[OrderItemOut]
    status_events: List[OrderStatusEventOut] = []
    promo_code: Optional[str] = None
    discount_amount: int = 0
    seller_id: Optional[str] = None
    seller_name: Optional[str] = None
    courier_id: Optional[str] = None
    courier_name: Optional[str] = None
    delivery_latitude: Optional[str] = None
    delivery_longitude: Optional[str] = None
    model_config = ConfigDict(from_attributes=True)


class StatusUpdate(BaseModel):
    status: str  # yangi | tayyor | yolda | yetkazildi | bekor


class PromoIn(BaseModel):
    code: str = Field(min_length=1, max_length=50)
    discount_type: str = Field(default="percent", pattern="^(percent|fixed)$")
    discount_value: int = Field(gt=0)
    min_order_total: int = Field(default=0, ge=0)
    usage_limit: Optional[int] = Field(default=None, gt=0)
    active: bool = True
    expires_at: Optional[datetime] = None

    @model_validator(mode="after")
    def validate_percent_limit(self):
        if self.discount_type == "percent" and self.discount_value > 100:
            raise ValueError("Foizli chegirma 100% dan oshmasligi kerak")
        return self


class PromoValidIn(BaseModel):
    code: str = Field(min_length=1, max_length=50)
    order_total: int = Field(ge=0)


class PromoValidOut(BaseModel):
    valid: bool
    code: str
    discount_type: Optional[str] = None
    discount_value: Optional[int] = None
    min_order_total: int = 0
    discount_amount: int = 0
    message: str = ""


class AnalyticsEventIn(BaseModel):
    event_type: str = Field(min_length=1, max_length=50)
    product_id: Optional[str] = None


class AnalyticsInsightOut(BaseModel):
    most_viewed: List[dict] = []
    most_added_to_cart: List[dict] = []
    most_abandoned: List[dict] = []
    total_views: int = 0
    total_add_to_cart: int = 0
    total_orders: int = 0
    conversion_rate: float = 0


class CartItemIn(BaseModel):
    product_id: str = Field(min_length=1)
    variant_id: Optional[str] = None
    qty: int = Field(default=1, gt=0)


class CartItemUpdateIn(BaseModel):
    qty: int = Field(gt=0)


class CartItemOut(BaseModel):
    id: str
    product_id: str
    variant_id: Optional[str]
    qty: int
    product_name: Optional[str] = None
    variant_label: Optional[str] = None
    color: Optional[str] = None
    emoji: Optional[str] = None
    category: Optional[str] = None
    price: Optional[int] = None
    max_stock: Optional[int] = None
    image_url: Optional[str] = None
    model_config = ConfigDict(from_attributes=True)


class NotificationOut(BaseModel):
    id: str
    telegram_user_id: int
    title: str
    body: str
    kind: str
    is_read: bool
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class LoyaltyOfferIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="")
    offer_type: str = Field(default="percent")
    value: int = Field(ge=0)
    min_total: int = Field(default=0, ge=0)
    active: bool = True
    starts_at: Optional[datetime] = None
    ends_at: Optional[datetime] = None


class LoyaltyOfferOut(LoyaltyOfferIn):
    id: str
    created_at: datetime
    model_config = ConfigDict(from_attributes=True)


class StockAlertOut(BaseModel):
    product_id: str
    product_name: str
    variant_label: str
    stock_qty: int


class StatsOut(BaseModel):
    date: str
    orders_count: int
    revenue: int
    items_sold: int
    top_products: List[dict]
    report_text: str


class AdminCheckOut(BaseModel):
    is_admin: bool
    is_seller: bool = False
    role: Optional[str] = None
    user_id: Optional[int] = None
    full_name: Optional[str] = None
    is_superadmin: bool = False
    admin_id: Optional[str] = None


class AdminIn(BaseModel):
    telegram_user_id: int = Field(gt=0)
    full_name: Optional[str] = Field(default=None, max_length=200)
    role: str = Field(default="seller", pattern="^(admin|seller|courier)$")
    daily_order_limit: int = Field(default=0, ge=0)
    channel_id: Optional[str] = Field(default=None, max_length=255)


class ProfileUpdate(BaseModel):
    full_name: Optional[str] = None
    phone: Optional[str] = None
    address: Optional[str] = None
    latitude: Optional[float] = Field(default=None, ge=-90, le=90)
    longitude: Optional[float] = Field(default=None, ge=-180, le=180)
    daily_order_limit: Optional[int] = Field(default=None, ge=0)
    orders_enabled: Optional[bool] = None
    channel_id: Optional[str] = Field(default=None, max_length=255)


class AdminOut(BaseModel):
    id: str
    telegram_user_id: int
    full_name: Optional[str]
    role: str = "seller"
    protected: bool = False
    orders_enabled: bool = True
    phone: Optional[str] = None
    address: Optional[str] = None
    latitude: Optional[str] = None
    longitude: Optional[str] = None
    daily_order_limit: int = 0
    remaining_order_slots: int = 0
    channel_id: Optional[str] = None
    model_config = ConfigDict(from_attributes=True)


class CategoryIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    slug: str = Field(min_length=1, max_length=100, pattern="^[a-z0-9-]+$")
    icon: str = Field(default="✨", max_length=10)
    active: bool = True


class CategoryOut(CategoryIn):
    id: str
    model_config = ConfigDict(from_attributes=True)


class HeroBannerIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    subtitle: str = Field(default="", max_length=500)
    image_url: Optional[str] = None
    button_text: str = Field(default="Mahsulotlarni ko'rish", max_length=100)
    button_link: str = Field(default="", max_length=500)
    active: bool = True


class HeroBannerOut(HeroBannerIn):
    id: str
    model_config = ConfigDict(from_attributes=True)


class StoreSettingsIn(BaseModel):
    store_name: str = Field(min_length=1, max_length=120)
    tagline: str = Field(default="", max_length=300)
    city: str = Field(default="Toshkent", max_length=100)
    delivery_note: str = Field(default="1 kunda yetkazish", max_length=150)
    phone: str = Field(default="+998 90 000 00 00", max_length=50)
    telegram_username: str = Field(default="@Tez_ShopBot", max_length=100)
    address: str = Field(default="", max_length=500)
    work_hours: str = Field(default="09:00 – 20:00", max_length=100)
    delivery_fee: int = Field(default=0, ge=0)
    free_delivery_from: int = Field(default=0, ge=0)
    channel_id: str = Field(default="", max_length=255)


class StoreSettingsOut(StoreSettingsIn):
    id: str
    model_config = ConfigDict(from_attributes=True)


class ShopUserProfileIn(BaseModel):
    first_name: Optional[str] = Field(default=None, max_length=150)
    language: Optional[str] = Field(default=None, pattern="^(uz|ru)$")
    phone: Optional[str] = Field(default=None, max_length=50)
    saved_address: Optional[str] = Field(default=None, max_length=1000)
    saved_latitude: Optional[float] = Field(default=None, ge=-90, le=90)
    saved_longitude: Optional[float] = Field(default=None, ge=-180, le=180)


class ShopUserOut(BaseModel):
    id: str
    telegram_user_id: int
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    username: Optional[str] = None
    language: str = "uz"
    phone: Optional[str] = None
    saved_address: Optional[str] = None
    saved_latitude: Optional[str] = None
    saved_longitude: Optional[str] = None
    orders_count: int = 0
    total_spent: int = 0
    created_at: datetime
    last_seen_at: datetime
    model_config = ConfigDict(from_attributes=True)


class CourierSummaryOut(BaseModel):
    date: str
    courier_id: Optional[str] = None
    courier_name: Optional[str] = None
    delivered_today_count: int = 0
    cash_collected_today: int = 0
    active_assigned_count: int = 0
    cash_expected_active: int = 0


class BroadcastIn(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    image_url: Optional[str] = Field(default=None, max_length=1000)


class BroadcastOut(BaseModel):
    ok: bool
    queued_recipients: int
