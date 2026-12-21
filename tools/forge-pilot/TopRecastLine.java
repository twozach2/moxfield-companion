package companion.forgepilot;

import forge.game.GameActionUtil;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostTap;
import forge.game.card.CardCollection;
import forge.game.keyword.Keyword;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.spellability.Spell;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.zone.ZoneType;

import java.util.List;
import java.util.Set;

/** Bounded draw from a tap/draw/return-to-top permanent with a checked top cast and optional life payoff. */
final class TopRecastLine implements ComboLine {
    static final String VERSION = "library-recast-v7";
    static final String LIFE_VERSION = "life-recast-payoff-v11";
    private static final int MAX_DRAWS = 3;
    private static final Set<String> DRAW_PARAMS = Set.of("AB", "Cost", "Defined", "NumCards",
            "SubAbility", "AILogic", "SpellDescription");
    private static final Set<String> RETURN_PARAMS = Set.of("DB", "Defined", "Origin", "Destination", "LibraryPosition");
    record Recipe(ComboPlan plan, boolean lifePaid) {
        String source() { return plan.pieces().get(0).name(); }
        String permission() { return plan.pieces().get(1).name(); }
        String discount() { return plan.pieces().get(2).name(); }
    }

    private final Recipe recipe;
    private int attemptedTurn = -1;
    private PhaseType phase;
    private int cardId = -1;
    private int waiting = -1;
    private int libraryBefore;
    private int cardsDrawnBefore;
    private int draws;
    private boolean recasting;
    private int lifeBeforeCast;
    private int castCountBefore;
    private int shotTurn = -1;
    private int shots;
    private LifeRecastPayoff.Shot pendingShot;
    private final java.util.Set<String> deployments = new java.util.HashSet<>();
    private int deploymentTurn = -1;
    private int attachTurn = -1;

    TopRecastLine(Recipe recipe) {
        this.recipe = recipe;
    }

    @Override
    public ComboPlan plan() {
        return recipe.plan();
    }

    @Override
    public ComboPilot.Kind actionKind(SpellAbility ability) {
        if (ability.getApi() == ApiType.DealDamage && !ability.isSpell()) return ComboPilot.Kind.RECAST_PAYOFF;
        if (!ability.isSpell()) return ability.getApi() == ApiType.Attach ? ComboPilot.Kind.RECAST_ATTACH
                : ComboPilot.Kind.RECAST_DRAW;
        return ability.getHostCard().isInZone(ZoneType.Library) ? ComboPilot.Kind.RECAST_CAST
                : ComboPilot.Kind.RECAST_DEPLOY;
    }

    @Override
    public boolean mayAssemble(ComboPilot pilot) {
        var player = pilot.getPlayer();
        var board = ManaLoopPilot.battlefield(player);
        var hand = ManaLoopAssembly.hand(player);
        var source = board.getOrDefault(recipe.source(), hand.get(recipe.source()));
        var permission = board.getOrDefault(recipe.permission(), hand.get(recipe.permission()));
        var discount = board.getOrDefault(recipe.discount(), hand.get(recipe.discount()));
        return player.getCardsIn(ZoneType.Library).size() > 1
                && (source == null || drawAbility(source) != null)
                && (permission == null || permissionShape(permission, false))
                && (discount == null || supportShape(discount, false));
    }

    @Override
    public SpellAbility chooseAction(ComboPilot pilot) {
        var player = pilot.getPlayer();
        var game = player.getGame();
        var phases = game.getPhaseHandler();
        int turn = phases.getTurn();
        var stack = game.getStack();
        if (shotTurn != turn || !pilot.isOwnMain() || (shots > 0 && phases.getPhase() != phase)) pendingShot = null;
        if (!pilot.isOwnMain() || turn != attemptedTurn || phases.getPhase() != phase) cardId = -1;
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            if (!recipe.lifePaid()) {
                if (stack.size() != 1 || !ManaLoopEvidence.matches(stack.peekAbility(), waiting)) cardId = -1;
                return null;
            }
            for (var entry : stack) {
                var sa = entry.getSpellAbility();
                if (pendingShot != null && !ManaLoopEvidence.matches(sa, pendingShot.ability().getId())) pendingShot = null;
                if (!ManaLoopEvidence.matches(sa, waiting) && !(recasting
                        && sa.isTrigger() && sa.getActivatingPlayer() == player
                        && recipe.discount().equals(sa.getHostCard().getName())
                        && LifeRecastPayoff.gainTrigger(sa))) cardId = -1;
            }
            return null;
        }

        var board = ManaLoopPilot.battlefield(player);
        var source = board.get(recipe.source());
        if (hasRecastRestriction(player)) return abandon();
        var permission = board.get(recipe.permission());
        var discount = board.get(recipe.discount());
        int maxDraws = recipe.lifePaid() ? LifeRecastPayoff.MAX_DRAWS : MAX_DRAWS;
        boolean continueShots = pendingShot != null && pendingShot.target().hasLost()
                && pilot.recastPayoffResolved(pendingShot);
        pendingShot = null;
        if (cardId >= 0) {
            if (recasting) {
                if (source == null || source.getId() != cardId
                        || player.getCardsIn(ZoneType.Library).size() != libraryBefore - 1) return abandon();
                if (recipe.lifePaid() && (LifeRecastPayoff.castCount(player) != castCountBefore + 1
                        || player.getLife() != (long) lifeBeforeCast + castCountBefore)) return abandon();
                draws++;
            } else {
                if (!active(permission, discount) || !player.canDraw()) return abandon();
                var library = player.getCardsIn(ZoneType.Library);
                if (library.size() != libraryBefore || player.getNumDrawnThisTurn() != cardsDrawnBefore + 1) {
                    return abandon();
                }
                Card top = library.get(0);
                // Only inspect the identity after checking the rules-granted visibility.
                if (!top.mayPlayerLook(player) || top.getId() != cardId || !top.getName().equals(recipe.source())) {
                    return abandon();
                }
                var cast = recast(top, permission, player);
                if (cast == null) return abandon();
                lifeBeforeCast = player.getLife();
                if (recipe.lifePaid()) castCountBefore = LifeRecastPayoff.castCount(player);
                recasting = true;
                waiting = cast.getId();
                pilot.watchRecast(recipe.plan().id(), cast);
                return cast;
            }
        }

        int projectedShots = 0;
        if (recipe.lifePaid() && source != null && active(permission, discount)
                && (continueShots || (shotTurn != turn && (cardId >= 0 || attemptedTurn != turn)))) {
            int funded = LifeRecastPayoff.fundedShots(discount, player);
            if (!continueShots && checkedDraw(source, player) != null) {
                projectedShots = LifeRecastPayoff.projectedShots(discount, source, player, maxDraws - (cardId < 0 ? 0 : draws));
            }
            if (funded > 0 && funded >= projectedShots && (shotTurn != turn || shots < 3)) {
                var shot = LifeRecastPayoff.lethalShot(discount, player);
                if (shot == null) return abandon();
                shots = shotTurn == turn ? shots + 1 : 1;
                shotTurn = turn;
                attemptedTurn = turn;
                phase = phases.getPhase();
                abandon();
                pendingShot = shot;
                pilot.watchRecastPayoff(plan().id(), shot);
                return shot.ability();
            }
        }
        if (cardId >= 0 && draws >= maxDraws) return abandon();
        if (cardId < 0 && attemptedTurn == turn) return null;
        var draw = source == null || !active(permission, discount) || !(recipe.lifePaid()
                ? projectedShots > 0
                : projectsFree(source, player))
                ? null : checkedDraw(source, player);
        if (draw == null) {
            if (cardId >= 0) return abandon();
            if (!recipe.lifePaid() && source != null && permission != null && discount != null
                    && !permissionShape(permission, true) && projectsFree(source, player)) {
                var attach = reconfigure(pilot, permission, discount, board, turn);
                if (attach != null) return attach;
            }
            return deploy(pilot, board, turn);
        }
        if (cardId < 0) draws = 0;
        attemptedTurn = turn;
        phase = phases.getPhase();
        cardId = source.getId();
        libraryBefore = player.getCardsIn(ZoneType.Library).size();
        cardsDrawnBefore = player.getNumDrawnThisTurn();
        recasting = false;
        waiting = draw.getId();
        return draw;
    }

    private SpellAbility reconfigure(ComboPilot pilot, Card permission, Card discount,
                                     java.util.Map<String, Card> board, int turn) {
        // Only steer a native reconfigure attachment needed by the configured permission.
        if (attachTurn == turn || permission.isEquipping() || !permission.hasKeyword(Keyword.RECONFIGURE)
                || !permissionShape(permission, false)) return null;
        var original = ManaLoopPilot.find(permission, ApiType.Attach);
        if (original == null || original.getSubAbility() != null || !original.usesTargeting()
                || !"Creature.YouCtrl+Other".equals(original.getParam("ValidTgts"))) return null;
        var player = pilot.getPlayer();
        // Prefer the already-required creature. Otherwise choose a stable legal target.
        var options = new CardCollection();
        if (discount.isCreature()) options.add(discount);
        for (var card : board.values()) {
            if (card != discount && card != permission && card.isCreature()) options.add(card);
        }
        for (var card : options) {
            var ability = original.copy(player);
            if (!ability.canTarget(card)) continue;
            ability.resetTargets();
            ability.getTargets().add(card);
            if (!ability.isTargetNumberValid() || !ability.canPlay()
                    || !ability.checkRestrictions(permission, player) || !pilot.canPay(ability)) continue;
            attachTurn = turn;
            return ability;
        }
        return null;
    }

    private SpellAbility deploy(ComboPilot pilot, java.util.Map<String, Card> board, int turn) {
        if (!mayAssemble(pilot)) return null;
        var hand = ManaLoopAssembly.hand(pilot.getPlayer());
        if (plan().pieces().stream().anyMatch(p -> !board.containsKey(p.name()) && !hand.containsKey(p.name()))) return null;
        if (turn != deploymentTurn) {
            deployments.clear();
            deploymentTurn = turn;
        }
        for (var piece : plan().pieces()) {
            var name = piece.name();
            var card = hand.get(name);
            if (board.containsKey(name) || card == null || card.isLand() || deployments.contains(name)) continue;
            var cast = pilot.castableFromHand(card, null);
            if (cast == null) continue;
            deployments.add(name);
            return cast;
        }
        return null;
    }

    private SpellAbility abandon() {
        cardId = -1;
        waiting = -1;
        return null;
    }

    private boolean active(Card permission, Card discount) {
        return permission != null && discount != null && permissionShape(permission, true) && supportShape(discount, true);
    }

    private boolean permissionShape(Card card, boolean active) {
        return card.getStaticAbilities().stream().anyMatch(sa ->
                "True".equals(sa.getParam("MayPlay")) && "Library".equals(sa.getParam("AffectedZone"))
                && sa.getParamOrDefault("Affected", "").contains("TopLibrary+YouCtrl")
                && (recipe.lifePaid() ? "PayLife<ConvertedManaCost>".equals(sa.getParam("MayPlayAltManaCost"))
                    : !sa.hasParam("MayPlayAltManaCost")) && !sa.hasParam("MayPlayWithoutManaCost")
                && (!active || sa.checkConditions(StaticAbilityMode.Continuous)));
    }

    private boolean supportShape(Card card, boolean active) {
        return recipe.lifePaid() ? LifeRecastPayoff.supports(card) : discountShape(card, active);
    }

    private static boolean discountShape(Card card, boolean active) {
        return card.getStaticAbilities().stream().anyMatch(sa ->
                sa.getParamOrDefault("Mode", "").equals("ReduceCost")
                && sa.getParamOrDefault("Amount", "").matches("[1-9]")
                && (!active || sa.checkConditions(StaticAbilityMode.ReduceCost)));
    }

    private static SpellAbility drawAbility(Card source) {
        var draw = ManaLoopPilot.find(source, ApiType.Draw);
        if (draw == null || draw.usesTargeting() || !draw.getMapParams().keySet().stream().allMatch(DRAW_PARAMS::contains)
                || !source.isArtifact() || source.getManaCost().getGenericCost() != 1 || !source.getManaCost().isPureGeneric()
                || !"You".equals(draw.getParamOrDefault("Defined", "You"))
                || !"1".equals(draw.getParamOrDefault("NumCards", "1"))
                || draw.getPayCosts().getCostParts().size() != 1 || !(draw.getPayCosts().getCostParts().get(0) instanceof CostTap)) {
            return null;
        }
        var back = draw.getSubAbility();
        return back != null && back.getApi() == ApiType.ChangeZone && back.getSubAbility() == null
                && !back.usesTargeting() && back.getMapParams().keySet().stream().allMatch(RETURN_PARAMS::contains)
                && "Self".equals(back.getParam("Defined")) && "Battlefield".equals(back.getParam("Origin"))
                && "Library".equals(back.getParam("Destination")) && "0".equals(back.getParam("LibraryPosition"))
                ? draw : null;
    }

    private static SpellAbility checkedDraw(Card card, Player player) {
        var original = drawAbility(card);
        if (original == null || card.getOwner() != player || !player.canDraw()
                || player.getCardsIn(ZoneType.Library).size() < 2) return null;
        var draw = original.copy(player);
        if (!draw.canPlay() || !draw.checkRestrictions(card, player)) return null;
        var cost = CostAdjustment.adjust(draw.getPayCosts(), draw, true);
        if (!cost.hasTapCost()) return null;
        var mana = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(mana, draw, player, null, true, false);
        return mana.isPaid() ? draw : null;
    }

    private SpellAbility recast(Card card, Card permission, Player player) {
        for (var original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() || original.getSubAbility() != null) continue;
            for (var option : GameActionUtil.getAlternativeCosts(original.copy(player), player, false)) {
                if (!(option instanceof Spell spell) || spell.getMayPlay() == null
                        || spell.getMayPlay().getHostCard() != permission
                        || !(recipe.lifePaid() ? LifeRecastPayoff.canPay(spell, player, LifeRecastPayoff.CAST_LIFE)
                            : free(spell, player))) continue;
                var castHost = spell.canPlayFromHost();
                if (castHost == null) continue;
                var previous = castHost.getCastSA();
                try {
                    if (spell.checkRestrictions(castHost, player)) return spell;
                } finally {
                    castHost.setCastSA(previous);
                }
            }
        }
        return null;
    }

    private static boolean free(SpellAbility spell, Player player) {
        var cost = CostAdjustment.adjust(spell.getPayCosts(), spell, true);
        if (!cost.isOnlyManaCost()) return false;
        var payable = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(payable, spell, player, null, true, false);
        return payable.isPaid();
    }

    private static boolean projectsFree(Card card, Player player) {
        return card.getSpells().stream().anyMatch(original -> original.isBasicSpell()
                && !original.usesTargeting() && original.getSubAbility() == null && free(original.copy(player), player));
    }

    private static boolean hasRecastRestriction(Player player) {
        for (var card : player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command))) {
            if (card.isPhasedOut()) continue;
            for (var ability : card.getStaticAbilities()) {
                // A quote made before a spell enters the stack can miss a casting tax.
                if (ability.checkConditions(StaticAbilityMode.RaiseCost)
                        || ability.checkConditions(StaticAbilityMode.CantBeCast)) return true;
            }
        }
        return false;
    }
}
