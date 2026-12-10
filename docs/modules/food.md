# Food

Meals from photos, nutrition labels, and words, estimated by the model and stored as dated nutrients.

## Data

- Entity `meal:<key>` (`doc-<documentId>` for a photo, `t<ms>` for words): `at`, `day`, `mealType`, `description`, `items` (per item: portion, grams, kcal, macros, confidence), `micros`, `totals`, `confidence`, `notes`, `docId`, `ownerText`. Linked `from` its document.
- One observation per nutrient per meal, `at` = time eaten, `entity_id` = the meal: `nutrition.kcal`, `protein_g`, `carbs_g`, `fat_g`, `fiber_g`, `sugar_g`, `satfat_g`, `sodium_mg`, `iron_mg`, `calcium_mg`, `potassium_mg`, `vitc_mg`, `vitd_mcg`, `b12_mcg`, `omega3_g`. A day's total is `onto.daily(metric, "sum")`. Saving a meal again replaces its observations.

## Document kinds

- `meal_photo`: a photo of food or a drink. The owner's note sets portion and time.
- `nutrition_label`: a label photo; per-serving values times servings eaten.

## Targets

From `person:me` and the latest `body.weight`: protein 1.6 g/kg; calories = Mifflin-St Jeor BMR x 1.2 + the 7-day average of `activity.active_kcal`, or BMR x 1.4 without activity data; fiber 30 to 38 g (25 to 30 g for women); sodium under 2300 mg. Missing inputs are listed on the page.

## Tools

`log_meal(description, at?, photo_path?)`, `meals(day)`, `nutrition(from, to?)`, `correct_meal(id, correction)`.

## Pages

`/food` (today), `/food/<YYYY-MM-DD>`: rings for calories, protein, fiber; meals with photos; breakdown; micronutrients; 14-day charts.

## Findings

Job `food.weekly`, Mondays 09:00, for the ISO week before: protein under 90% of target on 5+ logged days, fiber average under 75% of the low target, sodium average over the limit. Digest level, key `food.week.<YYYY-Www>.<pattern>`. Needs 4 logged days.
