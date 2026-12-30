-- 0075 · Partner review fixes: allow zero-commission base reversals so partial refunds stay proportional.

alter table partner_entries drop constraint ck_partner_entries_way;
alter table partner_entries add constraint ck_partner_entries_way
  check (case kind when 'commission' then amount_paise > 0 else amount_paise < 0 or (amount_paise = 0 and base_paise > 0) end);

create or replace function partner_settle(p_charge uuid) returns void
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  c billing_charges;
  partner uuid;
  e partner_entries;
  base bigint;
  back bigint;
  back_base bigint;
begin
  select * into c from billing_charges x where x.id = p_charge and x.kind = 'plan';
  if not found then return; end if;
  select r.partner_id into partner from partner_referrals r where r.agency_id = c.agency_id;
  if partner is null then return; end if;
  if c.paid_at < (select min(x.paid_at) from billing_charges x where x.agency_id = c.agency_id and x.kind = 'plan') then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('partner:' || partner::text, 0));

  select * into e from partner_entries x where x.charge_id = p_charge and x.kind = 'commission';
  if not found then
    if c.paid_at >= (select min(x.paid_at) from billing_charges x where x.agency_id = c.agency_id and x.kind = 'plan') + interval '12 months'
      or partner_is_self(partner, c.agency_id)
      or exists (select from partners p where p.agency_id = partner and p.stopped_at is not null) then return; end if;
    -- Prices are with 18% GST.
    base := round(c.amount_paise * 100 / 118.0);
    insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at)
      select gen_random_uuid(), partner, c.agency_id, c.id, 'commission', base, t.rate_bp, round(base * t.rate_bp / 10000.0), c.paid_at + interval '30 days'
      from partner_tier(partner) t where round(base * t.rate_bp / 10000.0) > 0
      returning * into e;
    if not found then return; end if;
  end if;

  -- From the total each time, so parts add up to the whole. Reverse base even when the rounded commission delta is zero.
  select round(e.amount_paise * c.refunded_paise / c.amount_paise::numeric) + coalesce(sum(x.amount_paise), 0),
      round(e.base_paise * c.refunded_paise / c.amount_paise::numeric) - coalesce(sum(x.base_paise), 0) into back, back_base
    from partner_entries x where x.charge_id = p_charge and x.kind = 'reversal';
  if back > 0 or back_base > 0 then
    insert into partner_entries (id, partner_id, agency_id, charge_id, kind, base_paise, rate_bp, amount_paise, payable_at)
      values (gen_random_uuid(), e.partner_id, c.agency_id, c.id, 'reversal', greatest(1, back_base), e.rate_bp, -greatest(0, back), e.payable_at);
  end if;
end $$;
