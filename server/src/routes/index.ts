import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import socialRouter from "./social";
import newsletterRouter from "./newsletter";
import affiliateIngestRouter from "./affiliate-ingest";
import feedsRouter from "./feeds";
import newsArchiveRouter from "./news-archive";
import weatherRouter from "./weather";
import affiliateRouter from "./affiliate";
import goRouter from "./go";
import favoritesRouter from "./favorites";
import commentaryRouter from "./commentary";
import translateArticleRouter from "./translate-article";
import subscribeRouter from "./subscribe";
import youtubeRouter from "./youtube";
import contactRouter from "./contact";
import opsFinanceRouter from "./ops-finance";
import opsGscRouter from "./ops-gsc";
import pushRouter from "./push";
import guidesRouter from "./guides";
import briefRouter from "./brief";
import stormRouter from "./storm";
import socialAnalyticsRouter from "./social-analytics";
import actionsRouter from "./actions";
import proposalsRouter from "./proposals";
import webcamsRouter from "./webcams";
import wmsRouter from "./wms";
import trackSignupRouter from "./track-signup";
import cabinsRouter from "./cabins";
import congaLineRouter from "./conga-line";
import aiVisibilityRouter from "./ai-visibility";
import searchScorecardRouter from "./search-scorecard";
import groupsRouter from "./groups";
import groupIntakeRouter from "./group-intake";
import groupMarketingRouter from "./group-marketing";
import groupFormsRouter from "./group-forms";
import groupDetailsRouter from "./group-details";
import contactTrailRouter from "./contact-trail";
import addressRouter from "./address";
import groupJourneyRouter from "./group-journey";
import groupAnalyticsRouter from "./group-analytics";
import myCruiseRouter from "./my-cruise";
import genieRouter from "./genie";
import leadsRouter from "./leads";
import bookingsRouter from "./bookings";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(socialRouter);
router.use(newsletterRouter);
router.use(affiliateIngestRouter);
router.use(feedsRouter);
router.use(newsArchiveRouter);
router.use(weatherRouter);
router.use(affiliateRouter);
router.use(goRouter);
router.use(favoritesRouter);
router.use(commentaryRouter);
router.use(translateArticleRouter);
router.use(subscribeRouter);
router.use(youtubeRouter);
router.use(contactRouter);
router.use(opsFinanceRouter);
router.use(opsGscRouter);
router.use(pushRouter);
router.use(guidesRouter);
router.use(briefRouter);
router.use(stormRouter);
router.use(socialAnalyticsRouter);
router.use(actionsRouter);
router.use(proposalsRouter);
router.use(webcamsRouter);
router.use(wmsRouter);
router.use(trackSignupRouter);
router.use(cabinsRouter);
router.use(congaLineRouter);
router.use(aiVisibilityRouter);
router.use(searchScorecardRouter);
router.use(groupIntakeRouter);
router.use(groupMarketingRouter);
router.use(groupDetailsRouter); // the guest's own "Your details" page (public, by private link)
router.use(contactTrailRouter); // the paper trail: every interaction with a person, kept when a guest or a group is deleted (Mark's token only)
router.use(addressRouter); // the post office's address lookup behind the details page's home address (public, limited per address)
router.use(groupFormsRouter); // before groupsRouter: its /groups/:id/:child routes would otherwise answer first
router.use(groupJourneyRouter); // likewise: its DELETE /groups/:id/journey/simulate would match groupsRouter's /groups/:id/:child/:rowId
router.use(groupAnalyticsRouter); // before groupsRouter: its GET /groups/:id would read "analytics" as a group id
router.use(myCruiseRouter);
router.use(genieRouter); // the Vacation Genie: the single-booking interview (public, by the interview's own key) and Mark's list of files
router.use(leadsRouter); // the Leads page: everyone who asked to hear from Mark, from any front door (Mark's token only)
router.use(bookingsRouter); // My Bookings: Mark's individual bookings, sale or prospect, and the documents he sends the client (Mark's token only)
router.use(groupsRouter);

export default router;
