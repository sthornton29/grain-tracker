-- 0106: a buyer's contact person and phone (2026-12-09).
-- Applied with `npx supabase db push --linked`.
--
-- The contract delivery sheet (lib/contract-sheet.ts) is the paper form the
-- farm keeps beside each contract and fills in by hand as trucks go out.
-- Its header has always carried "Contact & phone #" (John Bryan
-- 931-309-3001 on every TN Valley sheet since 2021). The buyer is where that
-- person lives: entered once in Settings -> Buyers, printed on every sheet
-- for that buyer. Either can be blank; the sheet then prints a line to write
-- it in.

alter table public.buyers add column if not exists contact_name text;
alter table public.buyers add column if not exists contact_phone text;

comment on column public.buyers.contact_name is
  'The person the farm deals with at this buyer (merchandiser, grain buyer). Printed on contract delivery sheets.';
comment on column public.buyers.contact_phone is
  'That contact''s phone number, as the farm writes it. Printed on contract delivery sheets.';
