package companion.forgepilot;

import forge.card.MagicColor;
import forge.card.mana.ManaCost;
import forge.game.player.Player;

import java.util.Arrays;
import java.util.List;

/** Immutable projection of ordinary WUBRGC mana, not a replacement for Forge payment. */
record ManaBudget(List<Integer> units) {
    private static final String COLORS = "WUBRGC";
    static final int COLORLESS = 5;

    record Price(ManaBudget exact, int generic) {
        static Price of(ManaCost cost) {
            if (cost.isNoCost()) return null;
            int[] units = new int[COLORS.length()];
            for (var shard : cost) {
                int color = switch (shard) {
                    case WHITE -> 0;
                    case BLUE -> 1;
                    case BLACK -> 2;
                    case RED -> 3;
                    case GREEN -> 4;
                    case COLORLESS -> COLORLESS;
                    default -> -1;
                };
                if (color == -1) return null;
                units[color]++;
            }
            return new Price(from(units), cost.getGenericCost());
        }
    }

    static ManaBudget pool(Player player) {
        int[] units = new int[COLORS.length()];
        for (var mana : player.getManaPool()) {
            if (mana.isRestricted() || mana.isSnow() || mana.isPersistentMana() || mana.isCombatMana()) return null;
            int color = COLORS.indexOf(MagicColor.toShortString(mana.getColor()));
            if (color < 0) return null;
            units[color]++;
        }
        return from(units);
    }

    static ManaBudget produced(String text) {
        int[] units = new int[COLORS.length()];
        for (String token : text.strip().split("\\s+")) {
            if (token.length() != 1) return null;
            int color = COLORS.indexOf(token);
            if (color < 0) return null;
            units[color]++;
        }
        return from(units);
    }

    ManaBudget plus(ManaBudget other) {
        int[] result = new int[COLORS.length()];
        for (int i = 0; i < result.length; i++) result[i] = units.get(i) + other.units.get(i);
        return from(result);
    }

    ManaBudget includingColor(String color) {
        int index = COLORS.indexOf(color);
        if (units.get(index) > 0) return this;
        int[] result = units.stream().mapToInt(Integer::intValue).toArray();
        result[index] = 1;
        return from(result);
    }

    // Choose no spend order for colored generic mana. For a cycle, model only forced spends:
    // exact pips, or generic mana from an entirely colorless pool.
    ManaBudget afterUntap(Price price) {
        if (!covers(price)) return null;
        if (price.generic > 0 && units.get(COLORLESS) != total()) return null;
        int[] result = new int[COLORS.length()];
        for (int i = 0; i < result.length; i++) result[i] = units.get(i) - price.exact.units.get(i);
        result[COLORLESS] -= price.generic;
        return from(result);
    }

    boolean covers(Price price) {
        for (int i = 0; i < units.size(); i++) {
            if (units.get(i) < price.exact.units.get(i)) return false;
        }
        return total() - price.exact.total() >= price.generic;
    }

    boolean strictlyImproves(ManaBudget before) {
        for (int i = 0; i < units.size(); i++) {
            if (units.get(i) < before.units.get(i)) return false;
        }
        return total() > before.total();
    }

    /** Ordinary colors are interchangeable when all remaining payments are generic. */
    ManaBudget forGenericCosts() {
        int amount = total();
        return units.get(COLORLESS) == amount ? this : new ManaBudget(List.of(0, 0, 0, 0, 0, amount));
    }

    boolean isEmpty() {
        return total() == 0;
    }

    private int total() {
        return units.stream().mapToInt(Integer::intValue).sum();
    }

    private static ManaBudget from(int[] units) {
        return new ManaBudget(Arrays.stream(units).boxed().toList());
    }
}
