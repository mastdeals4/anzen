UPDATE public.import_data SET date = make_date(2026, EXTRACT(MONTH FROM date)::int, EXTRACT(DAY FROM date)::int) WHERE false;;
