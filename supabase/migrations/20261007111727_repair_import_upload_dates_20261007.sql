UPDATE public.import_data SET date = date + INTERVAL '27 days' WHERE created_at >= '2026-10-07 11:13:19+00' AND created_at <= '2026-10-07 11:13:41+00' AND EXTRACT(DAY FROM date) = 26;;
