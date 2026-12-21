package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.ai.ComputerUtilCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.CostExile;
import forge.game.cost.CostSacrifice;
import forge.game.event.GameEventSpellResolved;
import forge.game.keyword.Keyword;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.List;

/** Recast the real Petal and Freeze; reserve public graveyard fuel and bound the storm batch. */
final class EscapeStormLine implements ComboLine {
    private final ComboPlan plan;
    private ComboPilot observer;
    private int turn = -1, petalId = -1, stormHost = -1, freezes, petalUses, copies, progress;
    private boolean deployed;

    EscapeStormLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() && ability.getHostCard().getName().equals(name(0))
                ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }
    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (game.getPhaseHandler().getTurn() != turn) {
            turn = game.getPhaseHandler().getTurn();
            petalId = stormHost = -1;
            freezes = petalUses = copies = progress = 0;
            deployed = false;
        }
        var stack = game.getStack();
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty() || freezes >= 3) return null;
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var grave = p.getCardsIn(ZoneType.Graveyard);
        var breach = board.get(name(0));
        var petal = board.get(name(1));
        if (petal == null) petal = hand.getOrDefault(name(1), grave.stream().filter(c -> c.getName().equals(name(1))).findFirst().orElse(null));
        var freeze = hand.getOrDefault(name(2), grave.stream().filter(c -> c.getName().equals(name(2))).findFirst().orElse(null));
        if (petal == null || freeze == null) return null;
        if (breach == null) {
            if (deployed) return null;
            var cast = pilot.castableFromHand(name(0));
            if (cast == null || !escapeSource(cast.getHostCard()) || !cast.getPayCosts().isOnlyManaCost()) return null;
            deployed = true;
            return cast;
        }
        if (!escapeSource(breach) || (petalId >= 0 && petal.getId() != petalId)) return null;
        var pool = ManaBudget.pool(p);
        if (pool == null) return null;
        int total = pool.units().stream().mapToInt(Integer::intValue).sum();
        int storm = stack.getSpellsCastThisTurn().size();
        if (storm >= 22 || p.getOpponents().stream().noneMatch(o -> !o.hasLost() && !o.getCardsIn(ZoneType.Library).isEmpty())) return null;
        int reserve = freeze.isInZone(ZoneType.Graveyard) ? 3 : 0;
        long fodder = grave.stream().filter(c -> !pilot.isPlanPiece(c.getName())).count();
        if (total >= 2 && pool.units().get(1) >= 1 && storm >= 2) {
            var target = p.getOpponents().stream().filter(o -> !o.hasLost() && !o.getCardsIn(ZoneType.Library).isEmpty())
                    .min(Comparator.comparingInt(o -> o.getCardsIn(ZoneType.Library).size())).orElse(null);
            var action = reserve == 0 ? pilot.castableFromHand(freeze, ApiType.Mill, target)
                    : fodder >= 3 ? escape(pilot, freeze, target) : null;
            if (!freezeSpell(action) || !action.getHostCard().hasKeyword(Keyword.STORM)) return null;
            if (observer == null) { observer = pilot; game.subscribeToEvents(this); }
            stormHost = freeze.getId();
            copies = 0;
            freezes++;
            return action;
        }
        if (petalUses >= 6 || fodder < reserve + (petal.isInZone(ZoneType.Battlefield) ? 0 : 3)) return null;
        if (!petal.isInZone(ZoneType.Battlefield)) {
            var action = petal.isInZone(ZoneType.Hand) ? pilot.castableFromHand(petal, null) : escape(pilot, petal, null);
            if (action != null) petalId = petal.getId();
            return action;
        }
        var original = ManaLoopPilot.find(petal, ApiType.Mana);
        if (original == null || !"Any".equals(original.getParam("Produced")) || original.getSubAbility() != null
                || !original.getPayCosts().hasTapCost() || original.getPayCosts().getCostParts().size() != 2
                || original.getPayCosts().getCostParts().stream().noneMatch(c -> c instanceof CostSacrifice cost && cost.payCostFromSource())) return null;
        var action = original.copy(p);
        if (!action.canPlay() || !action.checkRestrictions(petal, p)) return null;
        petalId = petal.getId();
        petalUses++;
        action.getManaPart().setExpressChoice("U");
        return action;
    }

    void stormTarget(ComboPilot pilot, SpellAbility ability) {
        var p = pilot.getPlayer();
        var active = p.getGame().getStack().getResolvingAbility();
        if (stormHost < 0 || !ability.isCopied() || !ability.isMayChooseNewTargets()
                || !freezeSpell(ability) || !ability.getHostCard().getName().equals(name(2)) || active == null
                || active.getHostCard().getId() != stormHost || !active.isTrigger()
                || active.getTrigger() == null || !active.getTrigger().isKeyword(Keyword.STORM)) return;
        var self = copies < 2 && p.getCardsIn(ZoneType.Library).size() > (copies + 1) * 3 + 1 && ability.canTarget(p);
        var target = self ? p : p.getOpponents().stream()
                .filter(o -> !o.hasLost() && !o.getCardsIn(ZoneType.Library).isEmpty() && ability.canTarget(o))
                .sorted(Comparator.comparingInt(o -> o.getCardsIn(ZoneType.Library).size())).skip(Math.max(0, copies - 2) % 3)
                .findFirst().orElse(null);
        copies++;
        if (target == null) return;
        ability.resetTargets();
        ability.getTargets().add(target);
        ability.setMayChooseNewTargets(false);
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var sa = p.getGame().getStack().getResolvingAbility();
        if (event.hasFizzled() || sa == null || sa.getId() != event.spell().getId() || sa.getActivatingPlayer() != p
                || !sa.getHostCard().getName().equals(name(2)) || !freezeSpell(sa) || !sa.isCopied() || progress++ >= 64) return;
        observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(2));
    }

    private SpellAbility escape(ComboPilot pilot, Card card, forge.game.player.Player target) {
        var p = pilot.getPlayer();
        for (var ability : card.getAllPossibleAbilities(p, true)) {
            if (!(ability instanceof Spell spell) || !spell.isEscape() || spell.usesTargeting() != (target != null)
                    || spell.getPayCosts().getCostParts().stream().noneMatch(part -> part instanceof CostExile exile
                    && "3".equals(exile.getAmount()) && "Card.Other".equals(exile.getType())
                    && exile.getFrom().equals(List.of(ZoneType.Graveyard)))) continue;
            spell.setActivatingPlayer(p);
            if (target != null) {
                if (!spell.canTarget(target)) continue;
                spell.resetTargets();
                spell.getTargets().add(target);
                if (!spell.isTargetNumberValid()) continue;
            }
            var host = spell.canPlayFromHost();
            if (host != null && spell.checkRestrictions(host, p) && ComputerUtilCost.canPayCost(spell, p, false)) return spell;
        }
        return null;
    }

    private static boolean freezeSpell(SpellAbility ability) {
        return ability != null && ability.getApi() == ApiType.Mill && ability.usesTargeting() && ability.getSubAbility() == null
                && "3".equals(ability.getParam("NumCards")) && "Player".equals(ability.getParam("ValidTgts"));
    }
    private static boolean escapeSource(Card c) {
        return c.getStaticAbilities().stream().anyMatch(a -> !a.isSuppressed() && "Card.YouOwn+nonLand".equals(a.getParam("Affected"))
                && "Graveyard".equals(a.getParam("AffectedZone"))
                && "Escape:CardManaCost ExileFromGrave<3/Card.Other/other>".equals(a.getParam("AddKeyword")));
    }
    private String name(int index) { return plan.pieces().get(index).name(); }
}
