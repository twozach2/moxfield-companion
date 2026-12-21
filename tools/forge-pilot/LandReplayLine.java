package companion.forgepilot;

import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.cost.Cost;
import forge.game.cost.CostPayLife;
import forge.game.keyword.Keyword;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.LandAbility;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.List;

/** Preserve the protection land through native upkeep sacrifice and replay. */
final class LandReplayLine implements ComboLine {
    private final ComboPlan plan;
    private int turn = -1, chasm = -1, fodder = -1, attempted = -1, replay = -1;
    private boolean deployed, reported;

    LandReplayLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }
    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (turn != game.getPhaseHandler().getTurn()) {
            turn = game.getPhaseHandler().getTurn();
            deployed = reported = false;
            fodder = replay = -1;
        }
        var stack = game.getStack();
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var land = board.get(name(1));
        var rest = p.getCardsIn(ZoneType.Graveyard);
        var source = board.get(name(0));
        if (source == null && !deployed && (land != null || hand.containsKey(name(1)) || rest.stream().anyMatch(c -> c.getName().equals(name(1))))) {
            var spell = pilot.castableFromHand(name(0));
            if (spell != null && permission(spell.getHostCard()) && spell.getPayCosts().isOnlyManaCost()) {
                deployed = true;
                return spell;
            }
        }
        if (source == null || !permission(source) || p.getCardsIn(ZoneType.Library).size() < 3) return null;
        if (replay >= 0 && !reported && land != null && land.getId() == chasm
                && p.getLandsInPlay().stream().anyMatch(c -> c.getId() == replay)) {
            reported = true;
            pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
        }
        if (land != null) {
            if (fodder < 0 || replay >= 0 || land.getId() != chasm) return null;
            for (var card : rest) {
                if (card.getId() != fodder || card.getOwner() != p) continue;
                var action = landAction(p, card);
                if (action != null) {
                    replay = fodder;
                    return action;
                }
            }
            return null;
        }
        if (attempted == turn || p.getMaxLandPlays() - p.getLandsPlayedThisTurn() < 2) return null;
        var candidate = rest.stream().filter(c -> c.getName().equals(name(1)) && c.getOwner() == p).findFirst().orElse(hand.get(name(1)));
        if (candidate == null || !protection(candidate)) return null;
        var basic = p.getLandsInPlay().stream().filter(c -> c.isBasicLand() && !c.isCreature() && !c.isPhasedOut()
                && c.getOwner() == p && c.getController() == p)
                .min(Comparator.comparing((Card c) -> !c.isTapped()).thenComparingInt(Card::getId)).orElse(null);
        if (basic == null) return null;
        var action = landAction(p, candidate);
        if (action == null) return null;
        attempted = turn;
        chasm = candidate.getId();
        fodder = basic.getId();
        return action;
    }

    CardCollectionView sacrifice(ComboPilot pilot, SpellAbility ability, int min, int max, CardCollectionView options) {
        if (chasm < 0 || fodder < 0 || min != 1 || max != 1 || ability.getHostCard().getId() != chasm
                || ability.getApi() != ApiType.Sacrifice || !"Land".equals(ability.getParam("SacValid"))
                || pilot.getPlayer().getGame().getStack().getResolvingAbility() == null) return null;
        return options.stream().filter(c -> c.getId() == fodder).findFirst()
                .map(c -> (CardCollectionView) new CardCollection(c)).orElse(null);
    }

    boolean declineUpkeep(SpellAbility ability, Cost cost) {
        var p = ability.getActivatingPlayer();
        return chasm >= 0 && p != null && ability.getHostCard().getId() == chasm && protection(ability.getHostCard())
                && p.getGame().getPhaseHandler().is(forge.game.phase.PhaseType.UPKEEP, p)
                && cost != null && cost.getCostParts().stream().anyMatch(CostPayLife.class::isInstance)
                && ManaLoopPilot.battlefield(p).containsKey(name(0));
    }

    private static LandAbility landAction(Player p, Card c) {
        if (!c.isLand()) return null;
        if (c.isInZone(ZoneType.Graveyard)) {
            for (var option : c.getMayPlay().values()) {
                if (!option.getPlayers().contains(p)) continue;
                var ability = new LandAbility(c, c.getCurrentState());
                ability.setActivatingPlayer(p);
                ability.setMayPlay(option);
                if (ability.canPlay() && p.canPlayLand(c, false, ability)) return ability;
            }
            return null;
        }
        var ability = new LandAbility(c, c.getCurrentState());
        ability.setActivatingPlayer(p);
        return ability.canPlay() && p.canPlayLand(c, false, ability) ? ability : null;
    }

    private static boolean permission(Card c) {
        return c.getStaticAbilities().stream().anyMatch(a -> !a.isSuppressed() && a.getMode().contains(StaticAbilityMode.Continuous)
                && "True".equals(a.getParam("MayPlay")) && "Land.YouOwn".equals(a.getParam("Affected"))
                && "Graveyard".equals(a.getParam("AffectedZone")))
                && c.getStaticAbilities().stream().anyMatch(a -> !a.isSuppressed() && "1".equals(a.getParam("AdjustLandPlays")));
    }

    private static boolean protection(Card c) {
        return c.isLand() && c.hasKeyword(Keyword.CUMULATIVE_UPKEEP)
                && c.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed() && r.getMode() == ReplacementType.DamageDone
                && "You".equals(r.getParam("ValidTarget")) && "True".equals(r.getParam("Prevent")));
    }

    private String name(int i) { return plan.pieces().get(i).name(); }
}
