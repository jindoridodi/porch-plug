-- A confirmed driver can retrieve only the address of their own reservation.
-- Public catalog and reservation rows remain free of private addresses.
create function public.reservation_address(p_reservation_id uuid)
returns table (address text, area text)
language sql stable security definer
set search_path = public, pg_temp
as $$
  select listing.address, listing.area
  from public.peer_reservations as reservation
  join public.peer_listings as listing on listing.id = reservation.listing_id
  where reservation.id = p_reservation_id
    and reservation.driver_id = auth.uid()
    and reservation.status = 'confirmed';
$$;

revoke all on function public.reservation_address(uuid) from public, anon;
grant execute on function public.reservation_address(uuid) to authenticated;
