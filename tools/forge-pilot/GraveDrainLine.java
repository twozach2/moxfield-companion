package companion.forgepilot;

import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.cost.CostSacrifice;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Set;

/** Verify the death, native Treasure payment, and the same fodder's legal graveyard recast. */
final class GraveDrainLine implements ComboLine, ScopedSacrifice {
    private record Life(Player player, int total) {}
    private final ComboPlan plan;
    private final Set<String> deployed = new java.util.HashSet<>();
    private int turn = -1;
    private int stage;
    private int attempts;
    private int offered = -1;
    private boolean stopped;
    private boolean choseCost;
    private int life;
    private Card fodder;
    private long timestamp;
    private List<Life> opponents;
    private Set<Integer> existingTreasure;
    private Card treasure;

    GraveDrainLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() && stage != 3 ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (game.getPhaseHandler().getTurn() != turn) {
            turn = game.getPhaseHandler().getTurn();
            stage = attempts = 0;
            stopped = false;
            deployed.clear();
        }
        if (!pilot.isOwnMain()) {
            if (stage != 0) stopped = true;
            return null;
        }
        var stack = game.getStack();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty() || stopped) return null;
        var board = ManaLoopPilot.battlefield(p);
        var outlet = board.get(name(0));
        var drain = board.get(name(2));
        var pool = ManaBudget.pool(p);
        if (outlet == null || drain == null) return stage == 0 ? deploy(pilot) : stop();
        if (pool == null || SacDrainLine.drainTrigger(drain) == null) return stop();
        if (stage == 3) {
            var returned = board.get(name(1));
            if (!pool.isEmpty() || returned == null || returned.getId() != fodder.getId()
                    || returned.getGameTimestamp() == timestamp) return stop();
            pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
            stage = 0;
        }
        if (stage == 0) {
            if (attempts >= 48 || p.getLife() < 2 || !pool.isEmpty() || interrupted(p)) return null;
            var creature = board.get(name(1));
            if (creature == null) return deploy(pilot);
            var nativeAbility = ManaLoopPilot.find(outlet, ApiType.Token);
            if (nativeAbility == null || nativeAbility.usesTargeting() || !treasureEffect(nativeAbility)
                    || creature.isToken() || creature.getOwner() != p || !zombieOtherThan(p, creature.getId())) return null;
            var sa = nativeAbility.copy(p);
            if (!sa.canPlay() || !sa.checkRestrictions(outlet, p) || !SacDrainLine.hasCost(sa.getPayCosts())
                    || !SacDrainLine.quotedCost(sa, p) || !creature.canBeSacrificedBy(sa, false)
                    || !p.canPayLife(1, false, sa)) return null;
            opponents = p.getOpponents().stream().filter(o -> !o.hasLost() && o.getLife() > 0 && o.canLoseLife())
                    .map(o -> new Life(o, o.getLife())).toList();
            if (opponents.isEmpty() || opponents.stream().noneMatch(l -> !l.player().cantLose()
                    && !l.player().cantLoseForZeroOrLessLife())) return null;
            choseCost = false;
            fodder = creature;
            timestamp = creature.getGameTimestamp();
            existingTreasure = p.getCardsIn(ZoneType.Battlefield).stream().filter(GraveDrainLine::isTreasure)
                    .map(Card::getId).collect(java.util.stream.Collectors.toSet());
            life = p.getLife();
            offered = sa.getId();
            stage = 1;
            attempts++;
            return sa;
        }
        var card = p.getCardsIn(ZoneType.Graveyard).stream().filter(g -> g.getId() == fodder.getId()).findFirst().orElse(null);
        if (card == null || !zombieOtherThan(p, card.getId()) || p.getLife() != life) return stop();
        if (stage == 1) {
            if (!choseCost || !pool.isEmpty() || opponents.stream().anyMatch(l -> l.player().getLife() != l.total() - 1)
                    || graveCast(card, p) == null) return stop();
            treasure = p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> isTreasure(c) && !existingTreasure.contains(c.getId())
                    && c.getController() == p && !c.isPhasedOut()).findFirst().orElse(null);
            if (treasure == null) return stop();
            var original = ManaLoopPilot.find(treasure, ApiType.Mana);
            if (original == null || !"Any".equals(original.getParam("Produced")) || original.getSubAbility() != null
                    || !original.getPayCosts().hasTapCost() || original.getPayCosts().getCostParts().size() != 2
                    || original.getPayCosts().getCostParts().stream().noneMatch(c -> c instanceof CostSacrifice sac
                    && sac.payCostFromSource() && "1".equals(sac.getAmount()))) return stop();
            var mana = original.copy(p);
            if (!mana.canPlay() || !mana.checkRestrictions(treasure, p)) return stop();
            mana.getManaPart().setExpressChoice("B");
            stage = 2;
            return mana;
        }
        if (treasure.isInZone(ZoneType.Battlefield) || !pool.equals(ManaBudget.produced("B"))) return stop();
        var spell = graveCast(card, p);
        if (spell == null || !pilot.canPay(spell)) return stop();
        stage = 3;
        return spell;
    }

    private static SpellAbility graveCast(Card card, Player p) {
        for (var option : card.getMayPlay().values()) {
            if (!option.getPlayers().contains(p) || option.getAltManaCost() != null) continue;
            for (var original : card.getSpells()) {
                if (!(original.copy(p) instanceof Spell spell) || !spell.isBasicSpell() || spell.usesTargeting()
                        || !spell.getPayCosts().isOnlyManaCost()) continue;
                var price = ManaLoopPilot.price(spell.getPayCosts(), false);
                if (price == null || price.generic() != 0 || !price.exact().equals(ManaBudget.produced("B"))) continue;
                spell.setMayPlay(option);
                var host = spell.canPlayFromHost();
                if (host != null && spell.checkRestrictions(host, p)) return spell;
            }
        }
        return null;
    }

    private SpellAbility deploy(ComboPilot pilot) {
        var board = ManaLoopPilot.battlefield(pilot.getPlayer());
        var hand = ManaLoopAssembly.hand(pilot.getPlayer());
        if (plan.pieces().stream().anyMatch(piece -> !board.containsKey(piece.name()) && !hand.containsKey(piece.name()))) return null;
        for (int i : List.of(2, 0, 1)) {
            if (board.containsKey(name(i)) || deployed.contains(name(i))) continue;
            var ability = pilot.castableFromHand(hand.get(name(i)), null);
            if (ability == null || !ability.getPayCosts().isOnlyManaCost()) return null;
            deployed.add(name(i));
            return ability;
        }
        return null;
    }

    @Override public boolean ownsPayment(SpellAbility ability) { return stage == 1 && ManaLoopEvidence.matches(ability, offered); }
    @Override public boolean awaitingPayment() { return stage == 1 && !choseCost; }
    @Override public CardCollectionView selectSacrifice(Player p, SpellAbility ability, String type, boolean effect,
                                                         int count, CardCollectionView excluded) {
        if (!awaitingPayment() || ability.getActivatingPlayer() != p || !"Creature.Other".equals(type) || effect || count != 1
                || fodder.getController() != p || !fodder.isInZone(ZoneType.Battlefield) || fodder.isPhasedOut()
                || fodder.getGameTimestamp() != timestamp || !fodder.canBeSacrificedBy(ability, false)
                || excluded.contains(fodder)) return null;
        choseCost = true;
        return new CardCollection(fodder);
    }

    private static boolean zombieOtherThan(Player p, int id) {
        return p.getCardsIn(ZoneType.Battlefield).stream().anyMatch(c -> c.getId() != id && c.getController() == p
                && !c.isPhasedOut() && c.isCreature() && c.getType().hasCreatureType("Zombie"));
    }

    private static boolean treasureEffect(SpellAbility sa) {
        return "c_a_treasure_sac".equals(sa.getParam("TokenScript")) && "You".equals(sa.getParam("TokenOwner"))
                && "1".equals(sa.getParamOrDefault("TokenAmount", "1")) && sa.getSubAbility() == null;
    }
    private static boolean interrupted(Player p) {
        return !p.canGainLife() || p.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).anyMatch(c -> c.getStaticAbilities().stream()
                        .anyMatch(s -> s.checkConditions(StaticAbilityMode.DisableTriggers))
                        || c.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed()
                        && (r.getMode() == ReplacementType.GainLife || r.getMode() == ReplacementType.PayLife
                        || r.getMode() == ReplacementType.CreateToken || (r.getMode() == ReplacementType.Moved
                        && r.getParamOrDefault("Destination", "").contains("Graveyard")))));
    }
    private static boolean isTreasure(Card card) { return card.isToken() && card.getType().hasSubtype("Treasure"); }
    private String name(int i) { return plan.pieces().get(i).name(); }
    private SpellAbility stop() { stopped = true; return null; }
}
