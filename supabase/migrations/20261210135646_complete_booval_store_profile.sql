-- Booval is provisioned by the POS rollout. Preserve its existing store ID
-- and contact details so orders and transfers use the same location.
update public.stores
set address_line_1 = 'K1/139 Brisbane Rd',
    suburb = 'Booval',
    state = 'QLD',
    postcode = '4304',
    opening_hours = 'Mon–Wed, Fri 9:00 AM – 5:00 PM, Thu 9:00 AM – 6:00 PM, Sat 9:00 AM – 4:00 PM, Sun 10:00 AM – 4:00 PM',
    short_description = 'Booval store for repairs, pickup orders and accessories.',
    hero_heading = 'TECHM8 Booval',
    hero_text = 'Pickup, repairs and everyday tech support from Booval.',
    seo_title = 'TECHM8 Booval',
    seo_description = 'Pickup and repair support from the Booval TECHM8 store.'
where slug = 'booval'
  and not is_test;
