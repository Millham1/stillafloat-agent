import { useEffect } from "react";
import { Switch, Route, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { ConfirmHost } from "@/components/confirm";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";

import { Layout } from "@/components/layout";
import { TokenGate } from "@/components/token-gate";
import Dashboard from "@/pages/dashboard";
import EditorialQueue from "@/pages/queue";
import ApprovedStories from "@/pages/approved";
import StoryArchive from "@/pages/archive";
import LiveFeeds from "@/pages/feeds";
import OperationalAlerts from "@/pages/alerts";
import AffiliateManager from "@/pages/affiliate";
import FavoritesManager from "@/pages/favorites";
import CommentaryManager from "@/pages/commentary";
import Subscribers from "@/pages/subscribers";
import Newsletter from "@/pages/newsletter";
import Finance from "@/pages/finance";
import Subscriptions from "@/pages/subscriptions";
import Overview from "@/pages/overview";
import Today from "@/pages/today";
import StormAlerts from "@/pages/storm-alerts";
import Diversions from "@/pages/diversions";
import Search from "@/pages/search";
import AiVisibility from "@/pages/ai-visibility";
import Ratings from "@/pages/ratings";
import Groups from "@/pages/groups";
import GroupIntake from "@/pages/group-intake";
import PaperTrail from "@/pages/paper-trail";
import VacationGenie from "@/pages/vacation-genie";
import Leads from "@/pages/leads";
import Bookings from "@/pages/bookings";
import { groupBookingsHref } from "@/lib/group-api";

/** Old links to the dashboard's workspace page land in the Group Bookings app (Mark 2026-10-25: its own app at /groups/). */
function ToGroupBookings() {
  useEffect(() => { window.location.replace(groupBookingsHref(window.location.search.slice(1))); }, []);
  return null;
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function Router() {
  return (
    <Layout>
      <Switch>
        <Route path="/" component={Overview} />
        <Route path="/today" component={Today} />
        <Route path="/editorial" component={Dashboard} />
        <Route path="/queue" component={EditorialQueue} />
        <Route path="/approved" component={ApprovedStories} />
        <Route path="/archive" component={StoryArchive} />
        <Route path="/feeds" component={LiveFeeds} />
        <Route path="/alerts" component={OperationalAlerts} />
        <Route path="/storm-alerts" component={StormAlerts} />
        <Route path="/diversions" component={Diversions} />
        <Route path="/search" component={Search} />
        <Route path="/ai-visibility" component={AiVisibility} />
        <Route path="/ratings" component={Ratings} />
        <Route path="/trail" component={PaperTrail} />
        <Route path="/genie" component={VacationGenie} />
        <Route path="/leads" component={Leads} />
        <Route path="/bookings" component={Bookings} />
        <Route path="/groups" component={Groups} />
        <Route path="/groups/new" component={GroupIntake} />
        {/* before /groups/:id, or "workspace" would be read as a group id */}
        <Route path="/groups/workspace" component={ToGroupBookings} />
        <Route path="/groups/:id" component={Groups} />
        {/* one group, level by level: /groups/<id>/leads|quotes|booked|details[/part] and /groups/<id>/lead|booking/<person> (Mark 2026-11-11) */}
        <Route path="/groups/:id/:view" component={Groups} />
        <Route path="/groups/:id/:view/:sub" component={Groups} />
        <Route path="/affiliate"   component={AffiliateManager} />
        <Route path="/favorites"   component={FavoritesManager} />
        <Route path="/commentary"  component={CommentaryManager} />
        <Route path="/subscribers" component={Subscribers} />
        <Route path="/newsletter"  component={Newsletter} />
        <Route path="/finance"       component={Finance} />
        <Route path="/subscriptions" component={Subscriptions} />
        <Route component={NotFound} />
      </Switch>
    </Layout>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <TokenGate>
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
            <Router />
          </WouterRouter>
          <Toaster />
          <ConfirmHost />
        </TokenGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
