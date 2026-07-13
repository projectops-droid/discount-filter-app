// app/routes/app.discount.filter.jsx
//
// Admin UI page with a single button that loops through ALL products
// in the store (paginated), calculates a discount_percentage from
// compare_at_price vs price, and writes it to a metafield
// (namespace: "app", key: "discount_percentage") for every eligible product.

import { useCallback } from "react";
import { useLoaderData, useFetcher } from "react-router";
import {
  Page,
  Card,
  Button,
  Text,
  Banner,
  BlockStack,
  Spinner,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";

// ---- Loader: just show a count of products for context ----
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(
    `#graphql
    query getProductCount {
      productsCount {
        count
      }
    }`
  );

  const data = await response.json();
  return { productCount: data.data?.productsCount?.count ?? null };
};

// ---- Helper: fetch ALL products via cursor pagination ----
async function fetchAllProducts(admin) {
  let products = [];
  let hasNextPage = true;
  let cursor = null;

  while (hasNextPage) {
    const response = await admin.graphql(
      `#graphql
      query getProducts($cursor: String) {
        products(first: 100, after: $cursor) {
          edges {
            cursor
            node {
              id
              variants(first: 1) {
                edges {
                  node {
                    price
                    compareAtPrice
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
          }
        }
      }`,
      { variables: { cursor } }
    );

    const data = await response.json();
    const edges = data.data.products.edges;

    products = products.concat(edges.map((e) => e.node));
    hasNextPage = data.data.products.pageInfo.hasNextPage;
    cursor = edges.length > 0 ? edges[edges.length - 1].cursor : null;
  }

  return products;
}

// ---- Helper: write metafields in batches of 25 (API limit per call) ----
async function setMetafieldsInBatches(admin, metafields) {
  const batchSize = 25;
  let updatedCount = 0;
  const userErrors = [];

  for (let i = 0; i < metafields.length; i += batchSize) {
    const batch = metafields.slice(i, i + batchSize);

    const response = await admin.graphql(
      `#graphql
      mutation setDiscountMetafields($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
          }
          userErrors {
            field
            message
          }
        }
      }`,
      { variables: { metafields: batch } }
    );

    const data = await response.json();
    updatedCount += data.data?.metafieldsSet?.metafields?.length || 0;
    if (data.data?.metafieldsSet?.userErrors?.length) {
      userErrors.push(...data.data.metafieldsSet.userErrors);
    }
  }

  return { updatedCount, userErrors };
}

// ---- Action: loop through ALL products and fill the metafield ----
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const allProducts = await fetchAllProducts(admin);

  const metafields = [];
  let skippedCount = 0;

  for (const product of allProducts) {
    const variant = product.variants.edges[0]?.node;
    const price = variant ? parseFloat(variant.price) : null;
    const compareAtPrice = variant?.compareAtPrice
      ? parseFloat(variant.compareAtPrice)
      : null;

    if (compareAtPrice && price && compareAtPrice > price) {
      const discountPercentage = Math.round(
        ((compareAtPrice - price) / compareAtPrice) * 100
      );

      metafields.push({
        ownerId: product.id,
        namespace: "app",
        key: "discount_percentage",
        type: "number_integer",
        value: discountPercentage.toString(),
      });
    } else {
      skippedCount++;
    }
  }

  if (metafields.length === 0) {
    return {
      success: true,
      updatedCount: 0,
      skippedCount,
      totalProducts: allProducts.length,
      userErrors: [],
    };
  }

  const { updatedCount, userErrors } = await setMetafieldsInBatches(
    admin,
    metafields
  );

  return {
    success: userErrors.length === 0,
    updatedCount,
    skippedCount,
    totalProducts: allProducts.length,
    userErrors,
  };
};

// ---- Component ----
export default function DiscountFilterPage() {
  const { productCount } = useLoaderData();
  const fetcher = useFetcher();

  const isRunning = fetcher.state === "submitting";

  const handleRunForAllProducts = useCallback(() => {
    fetcher.submit({}, { method: "post" });
  }, [fetcher]);

  return (
    <Page
      title="Discount Metafield Filler"
      primaryAction={{
        content: isRunning ? "Processing all products..." : "Run for all products",
        onAction: handleRunForAllProducts,
        disabled: isRunning,
        loading: isRunning,
      }}
    >
      <BlockStack gap="400">
        {fetcher.data && (
          <Banner
            tone={fetcher.data.success ? "success" : "critical"}
            title={
              fetcher.data.success
                ? `Done. Updated ${fetcher.data.updatedCount} of ${fetcher.data.totalProducts} products (${fetcher.data.skippedCount} skipped — no valid compare-at price).`
                : "Some updates failed."
            }
          >
            {fetcher.data.userErrors?.map((err, i) => (
              <p key={i}>{err.message}</p>
            ))}
          </Banner>
        )}

        <Card>
          <BlockStack gap="200">
            <Text variant="headingMd" as="h2">
              Auto-fill discount_percentage metafield
            </Text>
            <Text as="p" tone="subdued">
              {productCount !== null
                ? `Your store has ${productCount} products.`
                : "Loading product count..."}{" "}
              Clicking the button below will go through every product, calculate
              a discount percentage from compare-at price vs price, and write it
              to the <code>app.discount_percentage</code> metafield. Products
              without a valid compare-at price (i.e. no discount) are skipped.
            </Text>
            {isRunning && <Spinner size="small" />}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}