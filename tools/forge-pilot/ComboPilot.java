package companion.forgepilot;

import forge.LobbyPlayer;
import forge.StaticData;
import forge.card.ColorSet;
import forge.ai.AiController;
import forge.ai.ComputerUtilMana;
import forge.ai.ComputerUtilCost;
import forge.ai.LobbyPlayerAi;
import forge.ai.PlayerControllerAi;
import forge.card.ICardFace;
import forge.game.Game;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.phase.PhaseType;
import forge.game.player.DelayedReveal;
import forge.game.player.Player;
import forge.game.player.PlayerActionConfirmMode;
import forge.game.spellability.Spell;
import forge.game.spellability.AbilitySub;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;
import forge.game.trigger.WrappedAbility;
import forge.game.GameObject;
import forge.game.GameEntity;
import forge.game.cost.Cost;
import forge.util.collect.FCollectionView;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

/** Choose among reviewed lines, tutor for a missing piece, otherwise use the stock controller. */
final class ComboPilot extends PlayerControllerAi {
    static final String VERSION = "reviewed-combo-plans-v3";
    static final String TUTOR = "Demonic Tutor";

    enum Kind {
        OFFER_ACTION, NAME_CARD, OFFER_TUTOR, SELECT_TUTOR_TARGET,
        LOOP_DEPLOY, LOOP_DEPLOY_RESOLVED, LOOP_PREPARE_UNTAP, LOOP_TAP, LOOP_UNTAP, LOOP_FUND_PAYOFF,
        LOOP_PAYOFF, LOOP_PAYOFF_RESOLVED, RECAST_DEPLOY, RECAST_ATTACH, RECAST_DRAW, RECAST_CAST,
        RECAST_ON_STACK, RECAST_CYCLE_RESOLVED, RECAST_FIZZLED, RECAST_RESOLVED_WITHOUT_RETURN,
        RECAST_REMOVED_FROM_STACK, RECAST_STACK_ENTRY_UNOBSERVED, RECAST_RESOLUTION_UNOBSERVED,
        RECAST_PAYOFF, RECAST_PAYOFF_RESOLVED,
        PERSIST_ALL_AVAILABLE, PERSIST_ASSEMBLED, PERSIST_DEPLOY, PERSIST_SACRIFICE, PERSIST_CYCLE_RESOLVED,
        PERSIST_LIBRARY_EMPTIED, PERSIST_FAILED_DRAW_AFTER_MILL, PERSIST_DAMAGE_RESOLVED,
        SAC_DRAIN_DEPLOY, SAC_DRAIN_OFFER, SAC_DRAIN_RESOLVED, SAC_DRAIN_CYCLE_RESOLVED,
        NATIVE_DEPLOY, NATIVE_OFFER, NATIVE_PROGRESS, NATIVE_PAYOFF_RESOLVED
    }
    record Decision(String planId, Kind kind, String card) {}

    record Registration(ComboPlan plan, Supplier<ComboLine> factory) {
        ComboLine createLine() {
            ComboLine line = factory.get();
            if (!line.plan().equals(plan)) throw new IllegalStateException("wrong executor for " + plan.id());
            return line;
        }
    }

    /** Explicit order is the tiebreak when several eligible plans can use the same tutor. */
    static List<Registration> reviewedPlans(String absentName) {
        return List.of(
                new Registration(OracleConsultationPilot.PLAN, () -> new OracleConsultationPilot(absentName)),
                new Registration(PainterGrindstoneLine.PLAN, PainterGrindstoneLine::new));
    }

    static List<Registration> plansFor(Set<String> mainboardNames, String absentName) {
        return reviewedPlans(absentName).stream().filter(registration -> registration.plan().isInDeck(mainboardNames))
                .toList();
    }

    private enum Tutor {
        DEMONIC(TUTOR, ZoneType.Hand, "Card"),
        ENLIGHTENED("Enlightened Tutor", ZoneType.Library, "Artifact,Enchantment"),
        WORLDLY("Worldly Tutor", ZoneType.Library, "Creature"),
        VAMPIRIC("Vampiric Tutor", ZoneType.Library, "Card");

        final String name;
        final ZoneType destination;
        final String changeType;

        Tutor(String name, ZoneType destination, String changeType) {
            this.name = name;
            this.destination = destination;
            this.changeType = changeType;
        }

        boolean matches(SpellAbility spell) {
            if (spell.getApi() != ApiType.ChangeZone || !spell.getHostCard().getName().equals(name)
                    || !"Library".equals(spell.getParam("Origin"))
                    || !destination.name().equals(spell.getParam("Destination"))
                    || !changeType.equals(spell.getParam("ChangeType"))
                    || !"1".equals(spell.getParamOrDefault("ChangeNum", "1"))
                    || (destination == ZoneType.Library && !"0".equals(spell.getParam("LibraryPosition")))) return false;
            var sub = spell.getSubAbility();
            return this == VAMPIRIC ? sub != null && sub.getApi() == ApiType.LoseLife
                    && "2".equals(sub.getParam("LifeAmount")) && sub.getSubAbility() == null : sub == null;
        }

        boolean accepts(String piece) {
            if (this == DEMONIC || this == VAMPIRIC) return true;
            // Look up the recipe's declared name in public card data, not in the deck.
            var face = StaticData.instance().getCommonCards().getFaceByName(piece);
            return face != null && (this == WORLDLY ? face.getType().isCreature()
                    : face.getType().isArtifact() || face.getType().isEnchantment());
        }
    }

    private record TutorCandidate(String planId, String piece, BooleanSupplier stillMissing) {}
    private record TutorPlan(int spellId, Tutor tutor, TutorCandidate candidate) {}

    private final List<ComboLine> lines;
    private final ManaLoopPilot manaLoops;
    private final ManaLoopAssembly assembly;
    private final ManaLoopEvidence loopEvidence;
    private final RecastEvidence recastEvidence;
    private final List<PersistMillLine> persistLines;
    private final List<ScopedSacrifice> sacrificeLines;
    private final AiController sacrificeDecider;
    private final Consumer<Decision> trace;
    private int tutorAttemptTurn = -1;
    private TutorPlan tutorPlan;

    private ComboPilot(Game game, Player player, LobbyPlayer lobby, List<ComboLine> lines, List<ManaLoopRecipe> recipes,
                       Consumer<Decision> trace) {
        super(game, player, lobby);
        this.lines = List.copyOf(lines);
        this.trace = trace;
        this.manaLoops = new ManaLoopPilot(recipes, trace);
        this.assembly = new ManaLoopAssembly(recipes, trace);
        this.loopEvidence = recipes.isEmpty() ? null : new ManaLoopEvidence(player, game, trace);
        this.recastEvidence = lines.stream().anyMatch(TopRecastLine.class::isInstance)
                ? new RecastEvidence(player, game, trace) : null;
        this.persistLines = lines.stream().filter(PersistMillLine.class::isInstance)
                .map(PersistMillLine.class::cast).toList();
        this.sacrificeLines = lines.stream().filter(ScopedSacrifice.class::isInstance)
                .map(ScopedSacrifice.class::cast).toList();
        AiController stock = super.getAi();
        this.sacrificeDecider = sacrificeLines.isEmpty() ? null : new AiController(player, game) {
            @Override
            public CardCollectionView chooseSacrificeType(String type, SpellAbility ability, boolean effect,
                                                           int count, CardCollectionView excluded) {
                if (player.getController() == ComboPilot.this) {
                    for (var line : sacrificeLines) {
                        if (line.ownsPayment(ability)) {
                            return line.selectSacrifice(player, ability, type, effect, count, excluded);
                        }
                    }
                }
                return stock.chooseSacrificeType(type, ability, effect, count, excluded);
            }
        };
    }

    @Override
    public boolean chooseTargetsFor(SpellAbility ability) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                var choice = line.chooseTargets(this, ability);
                if (choice != null) return choice;
            }
        }
        return super.chooseTargetsFor(ability);
    }

    @Override
    public AiController getAi() {
        // Pinned Forge's AiCostDecision calls getAi().chooseSacrificeType directly.
        // Expose the selector only while Forge is paying costs for the offered activation.
        var stack = getPlayer().getGame().getStack();
        return sacrificeDecider != null && stack.isFrozen()
                && sacrificeLines.stream().anyMatch(ScopedSacrifice::awaitingPayment)
                ? sacrificeDecider : super.getAi();
    }

    @Override
    public CardCollectionView chooseCardsForEffect(CardCollectionView options, SpellAbility ability, String title,
                                                   int min, int max, boolean optional, Map<String, Object> params) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof BlinkManaLine blink) {
                    var cards = blink.chooseUntaps(this, options, ability, min, max);
                    if (cards != null) return cards;
                }
            }
        }
        return super.chooseCardsForEffect(options, ability, title, min, max, optional, params);
    }

    boolean isPlanPiece(String name) {
        return lines.stream().anyMatch(line -> line.plan().pieces().stream().anyMatch(p -> p.name().equals(name)))
                || manaLoops.usesPiece(name);
    }

    static LobbyPlayerAi focalSeat(String name, List<Registration> registrations, Consumer<Decision> trace) {
        return focalSeat(name, registrations, List.of(), trace);
    }

    static LobbyPlayerAi focalSeat(String name, List<Registration> registrations, List<ManaLoopRecipe> recipes,
                                   Consumer<Decision> trace) {
        var plans = List.copyOf(registrations);
        return new LobbyPlayerAi(name, Set.of()) {
            @Override
            public Player createIngamePlayer(Game game, int id) {
                Player player = new Player(getName(), game, id);
                var lines = plans.stream().map(Registration::createLine).toList();
                player.setFirstController(new ComboPilot(game, player, this, lines, recipes, trace));
                return player;
            }
        };
    }

    @Override
    public List<SpellAbility> chooseSpellAbilityToPlay() {
        var player = getPlayer();
        var game = player.getGame();
        if (player.getController() == this && game.getPhaseHandler().getPriorityPlayer() == player) {
            if (recastEvidence != null) recastEvidence.atPriority();
            for (ComboLine line : lines) {
                SpellAbility choice = line.chooseAction(this);
                if (choice != null) {
                    report(line.plan(), line.actionKind(choice), choice.getHostCard().getName());
                    return List.of(choice);
                }
            }
            SpellAbility loop = manaLoops.chooseAction(this);
            if (loop != null) return List.of(loop);
            if (isOwnMain() && game.getStack().isEmpty()) {
                SpellAbility deployment = assembly.chooseDeployment(this);
                if (deployment != null) return List.of(deployment);
                SpellAbility tutor = chooseTutor();
                if (tutor != null) return List.of(tutor);
            }
        }
        return super.chooseSpellAbilityToPlay();
    }

    boolean isOwnMain() {
        var phase = getPlayer().getGame().getPhaseHandler();
        return phase.getPlayerTurn() == getPlayer()
                && (phase.getPhase() == PhaseType.MAIN1 || phase.getPhase() == PhaseType.MAIN2);
    }

    private SpellAbility chooseTutor() {
        Player player = getPlayer();
        int turn = player.getGame().getPhaseHandler().getTurn();
        // These are the pinned engine's public search-prevention keywords.
        if (tutorAttemptTurn == turn || player.hasKeyword("CantSearchLibrary")
                || player.hasKeyword("Spells and abilities you control can't cause you to search your library.")) {
            return null;
        }
        Set<String> hand = namesIn(ZoneType.Hand);
        boolean extended = persistLines.stream().anyMatch(PersistMillLine::extendedTutors);
        if (!hand.contains(TUTOR) && (!extended || java.util.Arrays.stream(Tutor.values())
                .noneMatch(tutor -> hand.contains(tutor.name)))) return null;
        Set<String> battlefield = namesIn(ZoneType.Battlefield);
        for (var line : lines) {
            var plan = line.plan();
            var persist = line instanceof PersistMillLine p && p.extendedTutors() ? p : null;
            String missing = persist == null ? plan.missingPiece(hand, battlefield) : persist.tutorMissing(this);
            if (missing == null || (persist == null && !line.mayAssemble(this))) continue;
            var candidate = new TutorCandidate(plan.id(), missing, () -> persist == null
                    ? line.mayAssemble(this) && missing.equals(plan.missingPiece(namesIn(ZoneType.Hand), namesIn(ZoneType.Battlefield)))
                    : missing.equals(persist.tutorMissing(this)));
            for (Tutor tutor : persist == null ? List.of(Tutor.DEMONIC) : List.of(Tutor.values())) {
                if (!hand.contains(tutor.name) || !tutor.accepts(missing)) continue;
                if (tutor.destination == ZoneType.Library && (!player.canDraw()
                        || player.getCardsIn(ZoneType.Library).isEmpty()
                        || (tutor == Tutor.VAMPIRIC && player.getLife() <= 2))) continue;
                SpellAbility offered = offerTutor(turn, tutor, candidate);
                if (offered != null) return offered;
            }
        }
        var hint = assembly.tutorHint(player);
        return hint == null ? null : offerTutor(turn, Tutor.DEMONIC, new TutorCandidate(hint.recipe().id(), hint.piece(),
                () -> assembly.stillMissing(hint, player)));
    }

    private SpellAbility offerTutor(int turn, Tutor tutor, TutorCandidate candidate) {
        SpellAbility spell = castableFromHand(tutor.name);
        if (spell == null || !tutor.matches(spell)) return null;
        tutorAttemptTurn = turn;
        tutorPlan = new TutorPlan(spell.getId(), tutor, candidate);
        trace.accept(new Decision(candidate.planId(), Kind.OFFER_TUTOR, tutor.name));
        return spell;
    }

    @Override
    public Card chooseSingleCardForZoneChange(ZoneType destination, List<ZoneType> origin,
                                              SpellAbility ability, CardCollection choices,
                                              DelayedReveal delayedReveal, String prompt,
                                              boolean optional, Player decider) {
        Player player = getPlayer();
        if (player.getController() == this && decider == player) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var cards = repeat.exile(this, ability, choices, destination, origin, optional ? 0 : 1);
                    if (cards != null) return cards.isEmpty() ? null : cards.get(0);
                }
            }
        }
        if (tutorPlan != null && tutorPlan.spellId() == ability.getId()
                && ability == player.getGame().getStack().getResolvingAbility()
                && ability.getActivatingPlayer() == player && tutorPlan.tutor().matches(ability)
                && decider == player && player.getController() == this
                && destination == tutorPlan.tutor().destination && origin.equals(List.of(ZoneType.Library))) {
            var candidate = tutorPlan.candidate();
            tutorPlan = null;
            if (candidate.stillMissing().getAsBoolean()) {
                for (Card card : choices) {
                    if (card.getOwner() == player && card.getName().equals(candidate.piece())) {
                        if (delayedReveal != null) reveal(delayedReveal);
                        trace.accept(new Decision(candidate.planId(), Kind.SELECT_TUTOR_TARGET, card.getName()));
                        return card;
                    }
                }
            }
        }
        return super.chooseSingleCardForZoneChange(
                destination, origin, ability, choices, delayedReveal, prompt, optional, decider);
    }

    @Override
    public Map<Byte, Integer> specifyManaCombo(SpellAbility ability, ColorSet colors, int amount, boolean different) {
        if (!different && getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof StaffManaLine staff) {
                    var option = staff.manaChoice(ability, colors, amount);
                    if (option != null) return option;
                }
            }
        }
        return super.specifyManaCombo(ability, colors, amount, different);
    }

    @Override
    public void playSpellAbilityNoStack(SpellAbility ability, boolean mayChooseTargets) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof BlinkManaLine blink && blink.declineBlinkSurcharge(this, ability)) return;
            }
        }
        super.playSpellAbilityNoStack(ability, mayChooseTargets);
    }

    @Override
    public <T extends GameEntity> T chooseSingleEntityForEffect(FCollectionView<T> choices, DelayedReveal reveal,
                  SpellAbility ability, String prompt, boolean optional, Player related, Map<String, Object> params) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof FiniteStrategyLine finite) {
                    var target = finite.cloneChoice(this, choices, ability);
                    if (target != null) {
                        if (reveal != null) reveal(reveal);
                        return target;
                    }
                }
            }
        }
        return super.chooseSingleEntityForEffect(choices, reveal, ability, prompt, optional, related, params);
    }

    @Override
    public void declareAttackers(Player player, forge.game.combat.Combat combat) {
        if (player == getPlayer() && player.getController() == this) {
            for (var line : lines) {
                if (line instanceof SpellCopyLine copy && copy.splitLethalAttacks(this, combat)) return;
            }
        }
        super.declareAttackers(player, combat);
    }

    @Override
    public List<Card> exertAttackers(List<Card> attackers) {
        var result = super.exertAttackers(attackers);
        if (getPlayer().getController() == this) {
            for (var line : lines) {
                if (line instanceof TokenCombatLine combat) result = combat.exert(this, attackers, result);
            }
        }
        return result;
    }

    @Override
    public List<AbilitySub> chooseModeForAbility(SpellAbility ability, List<AbilitySub> choices, int min, int max, boolean repeat) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer() && !repeat) {
            for (var line : lines) {
                if (line instanceof SpellCopyLine copy) {
                    var modes = copy.chooseModes(this, ability, choices, min, max);
                    if (modes != null) return modes;
                }
            }
        }
        return super.chooseModeForAbility(ability, choices, min, max, repeat);
    }

    @Override
    public void orderAndPlaySimultaneousSa(List<SpellAbility> abilities) {
        if (getPlayer().getController() == this && lines.stream().anyMatch(line ->
                line instanceof SpellCopyLine || line instanceof EtbRepeatLine || line instanceof EscapeStormLine)) {
            var stock = new java.util.ArrayList<>(abilities);
            for (var ability : abilities) {
                if (ability.getActivatingPlayer() != getPlayer()) continue;
                for (var line : lines) {
                    if (ability.isCopied() && line instanceof SpellCopyLine copy) copy.bindCopy(this, ability);
                    else if (ability.isCopied() && line instanceof EscapeStormLine escape) escape.stormTarget(this, ability);
                    else if ((line instanceof SpellCopyLine copyLine && copyLine.bindTrigger(this, ability))
                            || (line instanceof EtbRepeatLine repeat && repeat.bindTrigger(this, ability))) {
                        forge.ai.ComputerUtil.playStack(ability, getPlayer(), getPlayer().getGame());
                        stock.remove(ability);
                        break;
                    }
                }
            }
            super.orderAndPlaySimultaneousSa(stock);
        } else super.orderAndPlaySimultaneousSa(abilities);
    }

    @Override
    public String chooseSomeType(String kind, SpellAbility ability, java.util.Collection<String> types, boolean optional) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var choice = repeat.type(ability, types);
                    if (choice != null) return choice;
                }
            }
        }
        return super.chooseSomeType(kind, ability, types, optional);
    }

    @Override
    public List<Card> chooseCardsForZoneChange(ZoneType destination, List<ZoneType> origin, SpellAbility ability,
            CardCollection choices, int min, int max, DelayedReveal reveal, String prompt, Player decider) {
        if (getPlayer().getController() == this && decider == getPlayer() && max > 0) {
            for (var line : lines) {
                if (line instanceof EtbRepeatLine repeat) {
                    var cards = repeat.exile(this, ability, choices, destination, origin, min);
                    if (cards != null) return cards;
                }
            }
        }
        return super.chooseCardsForZoneChange(destination, origin, ability, choices, min, max, reveal, prompt, decider);
    }

    @Override
    public CardCollectionView choosePermanentsToSacrifice(SpellAbility ability, int min, int max,
                                                           CardCollectionView choices, String message) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof LandReplayLine replay) {
                    var cards = replay.sacrifice(this, ability, min, max, choices);
                    if (cards != null) return cards;
                }
            }
        }
        return super.choosePermanentsToSacrifice(ability, min, max, choices, message);
    }

    @Override
    public boolean payCostToPreventEffect(Cost cost, SpellAbility ability, boolean alreadyPaid, FCollectionView<Player> payers) {
        if (getPlayer().getController() == this && ability.getActivatingPlayer() == getPlayer()) {
            for (var line : lines) {
                if (line instanceof LandReplayLine replay && replay.declineUpkeep(ability, cost)) return false;
            }
        }
        return super.payCostToPreventEffect(cost, ability, alreadyPaid, payers);
    }

    @Override
    public boolean confirmTrigger(WrappedAbility ability) {
        if (getPlayer().getController() == this) {
            for (var line : lines) {
                var choice = line.confirmTrigger(this, ability);
                if (choice != null) return choice;
            }
        }
        return super.confirmTrigger(ability);
    }

    @Override
    public boolean confirmAction(SpellAbility ability, PlayerActionConfirmMode mode, String message,
                                 List<String> options, Card card, Map<String, Object> params) {
        if (getPlayer().getController() == this && mode == null && ability != null) {
            for (var line : lines) {
                var choice = line.confirmAction(this, ability);
                if (choice != null) return choice;
            }
        }
        return super.confirmAction(ability, mode, message, options, card, params);
    }

    @Override
    public String chooseCardName(SpellAbility spell, Predicate<ICardFace> allowed, String valid, String message) {
        if (getPlayer().getController() == this) {
            for (ComboLine line : lines) {
                String choice = line.chooseCardName(this, spell, allowed);
                if (choice != null) {
                    report(line.plan(), Kind.NAME_CARD, choice);
                    return choice;
                }
            }
        }
        return super.chooseCardName(spell, allowed, valid, message);
    }

    Set<String> namesIn(ZoneType zone) {
        var names = new HashSet<String>();
        for (Card card : getPlayer().getCardsIn(zone)) {
            if (zone != ZoneType.Battlefield || (card.getController() == getPlayer() && !card.isPhasedOut())) {
                names.add(card.getName());
            }
        }
        return names;
    }

    boolean canPay(SpellAbility ability) {
        return ComputerUtilMana.canPayManaCost(ability, getPlayer(), 0, false);
    }

    SpellAbility castableFromHand(String name) {
        for (Card card : getPlayer().getCardsIn(ZoneType.Hand)) {
            if (!card.getName().equals(name)) continue;
            SpellAbility spell = castableFromHand(card, null);
            if (spell != null) return spell;
        }
        return null;
    }

    SpellAbility castableFromHand(Card card, Card attachTo) {
        return castableFromHand(card, attachTo == null ? null : ApiType.Attach, attachTo);
    }

    SpellAbility castableFromHand(Card card, ApiType api, GameObject target) {
        return castableWithTargets(card, api, target == null ? List.of() : List.of(target));
    }

    SpellAbility castableWithTargets(Card card, ApiType api, List<? extends GameObject> targets) {
        Player player = getPlayer();
        for (SpellAbility original : card.getSpells()) {
            if (!original.isBasicSpell() || original.usesTargeting() != !targets.isEmpty()
                    || (api != null && original.getApi() != api)
                    || !(original.copy(player) instanceof Spell spell)) continue;
            if (!targets.isEmpty()) {
                if (api == ApiType.Attach && spell.getSubAbility() != null) continue;
                spell.resetTargets();
                for (GameObject target : targets) {
                    if (!spell.canTarget(target)) break;
                    spell.getTargets().add(target);
                }
                if (spell.getTargets().size() != targets.size()) continue;
                if (!spell.isTargetNumberValid()) continue;
            }
            Card castHost = spell.canPlayFromHost();
            // Forge's canPlay() does not perform the separate static restriction check.
            if (castHost == null) continue;
            var previousCast = castHost.getCastSA();
            boolean allowed;
            try {
                allowed = spell.checkRestrictions(castHost, player);
            } finally {
                castHost.setCastSA(previousCast);
            }
            if (allowed && (targets.isEmpty() ? canPay(spell) : ComputerUtilCost.canPayCost(spell, player, false))) {
                return spell;
            }
        }
        return null;
    }

    void watchDeployment(ManaLoopRecipe recipe, SpellAbility spell, Card attachTo) {
        loopEvidence.watchDeployment(recipe, spell, attachTo);
    }

    void watchPayoff(ManaLoopRecipe recipe, SpellAbility ability, Player target) {
        loopEvidence.watchPayoff(recipe, ability, target);
    }

    void watchRecast(String recipeId, SpellAbility ability) {
        recastEvidence.watch(recipeId, ability);
    }

    void watchRecastPayoff(String recipeId, LifeRecastPayoff.Shot shot) {
        recastEvidence.watchPayoff(recipeId, shot);
    }

    boolean recastPayoffResolved(LifeRecastPayoff.Shot shot) {
        return recastEvidence.payoffResolved(shot);
    }

    private void report(ComboPlan plan, Kind kind, String card) {
        reportRecipe(plan.id(), kind, card);
    }

    void reportRecipe(String planId, Kind kind, String card) {
        trace.accept(new Decision(planId, kind, card));
    }

    void reportGameEnd() {
        if (recastEvidence != null) recastEvidence.finishUnconfirmed();
        for (var line : persistLines) line.reportGameEnd(this);
    }
}
